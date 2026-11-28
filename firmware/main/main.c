/*
 * Smart Parcel Box firmware (ESP-Mosaico, ESP32-S31).
 * Wi-Fi STA + mDNS "parcelbox" + HTTP API (see docs/DEVICE_API.md).
 * Based on BSP examples: interaction_board_demo, wifi_http_cam, imu_gesture.
 */

#include <ctype.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bsp/esp_mosaico.h"
#include "bsp/audio.h"
#include "lwip/sockets.h"
#include "driver/jpeg_encode.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "linux/videodev2.h"
#include "mdns.h"
#include "mosaico_module_camera.h"
#include "mosaico_module_interact.h"
#include "nvs_flash.h"
#include "face.h"

static const char *TAG = "parcel_box";

#define JPEG_QUALITY     65
#define PV_W             280
#define PV_H             280 /* square: centre of the camera frame */
#define JPEG_TIMEOUT_MS  1000
#define SHAKE_DELTA_G    1.6f
#define IMU_PERIOD_MS    40

#define UI_BG            0xFFF4DC /* must match the flattened background of the face GIFs */
#define UI_TEXT          0x3B2416 /* dark brown */
#define UI_TEXT_MUTED    0x8A6F5C
#define UI_ALERT         0xB91C1C
#define TEXT_Y_GIF       268 /* title top below the 240 px GIF */
#define TEXT_Y_TALL      302 /* title top below the camera preview / drawn face */

#define NET_NO_IP_US     (15 * 1000000LL) /* no IP within this -> other network */
#define NET_NO_LAPTOP_US (25 * 1000000LL) /* IP but no GET /state within this -> other network */
#define NET_LOST_US      (60 * 1000000LL) /* laptop silent this long -> search again */

/* ---------------- shared state ---------------- */

typedef enum { LED_MODE_OFF = 0, LED_MODE_COLOR, LED_MODE_FLASH_RED, LED_MODE_AUTO } led_mode_t;

typedef struct {
    /* interaction */
    bool interaction;
    bool pir;
    bool left;
    bool right;
    int light;
    int light_raw;
    /* imu */
    bool imu_ok;
    float tilt_deg;
    bool shake_latched;
    uint32_t shake_count;
    /* ai button */
    bool ai;
    uint32_t ai_presses;
    uint32_t no_presses; /* on-screen NO button */
    /* camera */
    bool camera;
    /* leds requested by /ui */
    led_mode_t led_mode;
    uint8_t led_r, led_g, led_b;
    int brightness; /* 0-100, -1 = auto */
    char ip[20];
} app_state_t;

static app_state_t s_st = {.led_mode = LED_MODE_AUTO, .brightness = -1, .ip = "no wifi"};
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
#define ST_LOCK()   portENTER_CRITICAL(&s_lock)
#define ST_UNLOCK() portEXIT_CRITICAL(&s_lock)

static atomic_bool s_calibrate_req;
static atomic_bool s_led_dirty;
static atomic_bool s_reconnect_req; /* set on Wi-Fi disconnect, handled by wifi_manager_task */
static atomic_int s_net;            /* index into s_nets */
static int64_t s_last_state_us;     /* last GET /state, guarded by s_lock */

typedef struct {
    const char *ssid;
    const char *password;
} wifi_net_t;

static const wifi_net_t s_nets[2] = {
    {CONFIG_PARCEL_WIFI_SSID, CONFIG_PARCEL_WIFI_PASSWORD},
    {CONFIG_PARCEL_WIFI_SSID2, CONFIG_PARCEL_WIFI_PASSWORD2},
};

/* Short name for the screen. The fallback is the phone hotspot. */
static const char *net_name(int i)
{
    return i == 0 ? CONFIG_PARCEL_WIFI_SSID : "hotspot";
}

/* ---------------- UI ---------------- */

static lv_obj_t *s_title;
static lv_obj_t *s_subtitle;
static lv_obj_t *s_status;
static lv_obj_t *s_alert_frame; /* thin red border for the alarm / angry state */
static bool s_ui_owned;         /* POST /ui set the screen; guarded by the display lock */

static lv_obj_t *s_btn_yes, *s_btn_yes_label, *s_btn_no;
static lv_obj_t *s_pv_img;
static lv_image_dsc_t s_pv_dsc;
static atomic_bool s_preview_on;

/* On-screen YES / DONE counts like an AI-button press, so the server needs one signal. */
static void touch_btn_cb(lv_event_t *e)
{
    const bool is_no = lv_event_get_user_data(e) != NULL;
    ST_LOCK();
    if (is_no) {
        s_st.no_presses++;
    } else {
        s_st.ai_presses++;
    }
    ST_UNLOCK();
}

static lv_obj_t *make_touch_btn(lv_obj_t *parent, const char *text, uint32_t color, bool is_no, lv_obj_t **label_out)
{
    lv_obj_t *b = lv_button_create(parent);
    lv_obj_set_size(b, 190, 62);
    lv_obj_set_style_radius(b, 31, 0);
    lv_obj_set_style_bg_color(b, lv_color_hex(color), 0);
    lv_obj_set_style_border_width(b, 3, 0);
    lv_obj_set_style_border_color(b, lv_color_hex(UI_TEXT), 0);
    lv_obj_t *l = lv_label_create(b);
    lv_obj_set_style_text_font(l, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(l, lv_color_hex(0xFFFFFF), 0);
    lv_label_set_text(l, text);
    lv_obj_center(l);
    lv_obj_add_event_cb(b, touch_btn_cb, LV_EVENT_CLICKED, is_no ? (void *)1 : NULL);
    lv_obj_add_flag(b, LV_OBJ_FLAG_HIDDEN);
    if (label_out) {
        *label_out = l;
    }
    return b;
}

/* Text sits higher under the GIF; lower when the preview or drawn face needs the room.
 * Caller must hold display lock. */
static void ui_layout(void)
{
    const bool tall = atomic_load(&s_preview_on) || !face_is_gif();
    lv_obj_align(s_title, LV_ALIGN_TOP_MID, 0, tall ? TEXT_Y_TALL : TEXT_Y_GIF);
    lv_obj_align_to(s_subtitle, s_title, LV_ALIGN_OUT_BOTTOM_MID, 0, tall ? 4 : 8);
}

/* The background stays cream; alarm only adds a red frame and red title.
 * Caller must hold display lock. */
static void ui_alert(bool on)
{
    lv_obj_set_style_text_color(s_title, lv_color_hex(on ? UI_ALERT : UI_TEXT), 0);
    if (on) {
        lv_obj_remove_flag(s_alert_frame, LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_obj_add_flag(s_alert_frame, LV_OBJ_FLAG_HIDDEN);
    }
}

/* Caller must hold display lock. */
static void ui_mode(const char *screen)
{
    const bool ask = strcmp(screen, "wake") == 0;
    const bool drop = strcmp(screen, "drop") == 0;
    const bool scan = strcmp(screen, "scan") == 0;
    lv_obj_add_flag(s_btn_yes, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(s_btn_no, LV_OBJ_FLAG_HIDDEN);
    if (ask) {
        lv_label_set_text(s_btn_yes_label, "YES!");
        lv_obj_align(s_btn_yes, LV_ALIGN_BOTTOM_MID, -105, -34);
        lv_obj_align(s_btn_no, LV_ALIGN_BOTTOM_MID, 105, -34);
        lv_obj_remove_flag(s_btn_yes, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(s_btn_no, LV_OBJ_FLAG_HIDDEN);
    } else if (drop) {
        lv_label_set_text(s_btn_yes_label, "DONE");
        lv_obj_align(s_btn_yes, LV_ALIGN_BOTTOM_MID, 0, -34);
        lv_obj_remove_flag(s_btn_yes, LV_OBJ_FLAG_HIDDEN);
    }
    atomic_store(&s_preview_on, scan);
    if (!scan) {
        lv_obj_add_flag(s_pv_img, LV_OBJ_FLAG_HIDDEN);
    }
}

static void ui_create(void)
{
    lv_obj_t *scr = lv_screen_active();
    lv_obj_remove_flag(scr, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(scr, lv_color_hex(UI_BG), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    face_create(scr);

    s_title = lv_label_create(scr);
    lv_obj_set_width(s_title, 420);
    lv_label_set_long_mode(s_title, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(s_title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(s_title, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(s_title, lv_color_hex(UI_TEXT), 0);
    lv_label_set_text(s_title, "Parcel Box");

    s_subtitle = lv_label_create(scr);
    lv_obj_set_width(s_subtitle, 420);
    lv_label_set_long_mode(s_subtitle, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(s_subtitle, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(s_subtitle, &lv_font_montserrat_20, 0);
    lv_obj_set_style_text_color(s_subtitle, lv_color_hex(UI_TEXT), 0);
    lv_label_set_text(s_subtitle, "Connecting Wi-Fi...");

    s_status = lv_label_create(scr);
    lv_obj_set_width(s_status, 440);
    lv_obj_set_style_text_align(s_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(s_status, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(s_status, lv_color_hex(UI_TEXT_MUTED), 0);
    lv_label_set_text(s_status, "");
    lv_obj_align(s_status, LV_ALIGN_BOTTOM_MID, 0, -10);

    s_pv_img = lv_image_create(scr);
    lv_obj_align(s_pv_img, LV_ALIGN_TOP_MID, 0, 18);
    lv_obj_add_flag(s_pv_img, LV_OBJ_FLAG_HIDDEN);
    s_btn_yes = make_touch_btn(scr, "YES!", 0x16A34A, false, &s_btn_yes_label);
    s_btn_no = make_touch_btn(scr, "NO", 0x475569, true, NULL);

    /* overlay, so showing the border never shifts the layout */
    s_alert_frame = lv_obj_create(scr);
    lv_obj_remove_style_all(s_alert_frame);
    lv_obj_set_size(s_alert_frame, lv_pct(100), lv_pct(100));
    lv_obj_center(s_alert_frame);
    lv_obj_set_style_border_width(s_alert_frame, 5, 0);
    lv_obj_set_style_border_color(s_alert_frame, lv_color_hex(UI_ALERT), 0);
    lv_obj_set_style_border_opa(s_alert_frame, LV_OPA_COVER, 0);
    lv_obj_remove_flag(s_alert_frame, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_flag(s_alert_frame, LV_OBJ_FLAG_HIDDEN);
    ui_layout();
}

/* Caller must hold display lock. */
static void ui_set(const char *title, const char *subtitle)
{
    if (title) {
        lv_label_set_text(s_title, title);
    }
    if (subtitle) {
        lv_label_set_text(s_subtitle, subtitle);
    }
    ui_layout();
}

static void status_task(void *arg)
{
    (void)arg;
    char buf[96];
    while (true) {
        app_state_t st;
        ST_LOCK();
        st = s_st;
        ST_UNLOCK();
        const char *net = net_name(atomic_load(&s_net));
        if (st.interaction) {
            snprintf(buf, sizeof(buf), "%.12s %s  |  PIR %s  |  light %d%%", net, st.ip, st.pir ? "ON" : "off",
                     st.light);
        } else {
            snprintf(buf, sizeof(buf), "%.12s %s  |  no interaction module", net, st.ip);
        }
        if (bsp_display_lock(200)) {
            lv_label_set_text(s_status, buf);
            bsp_display_unlock();
        }
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}

/* ---------------- Wi-Fi STA + mDNS ---------------- */

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        ST_LOCK();
        strcpy(s_st.ip, "no wifi");
        ST_UNLOCK();
        const wifi_event_sta_disconnected_t *ev = (const wifi_event_sta_disconnected_t *)data;
        ESP_LOGW(TAG, "Wi-Fi disconnected (reason %d)", ev->reason);
        atomic_store(&s_reconnect_req, true); /* wifi_manager_task retries, so it never races a switch */
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *ev = (const ip_event_got_ip_t *)data;
        char ip[20];
        snprintf(ip, sizeof(ip), IPSTR, IP2STR(&ev->ip_info.ip));
        ST_LOCK();
        strcpy(s_st.ip, ip);
        ST_UNLOCK();
        ESP_LOGI(TAG, "Got IP: %s  (http://parcelbox.local/)", ip);
    }
}

static esp_err_t wifi_apply(int i)
{
    wifi_config_t wc = {0};
    /* wc is zeroed; a full-length SSID / password needs no terminator */
    memcpy(wc.sta.ssid, s_nets[i].ssid, strnlen(s_nets[i].ssid, sizeof(wc.sta.ssid)));
    memcpy(wc.sta.password, s_nets[i].password, strnlen(s_nets[i].password, sizeof(wc.sta.password)));
    wc.sta.threshold.authmode = strlen(s_nets[i].password) ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN;
    wc.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH; /* iPhone hotspot uses WPA3 with H2E */
    return esp_wifi_set_config(WIFI_IF_STA, &wc);
}

static esp_err_t wifi_sta_start(void)
{
    ESP_RETURN_ON_ERROR(esp_netif_init(), TAG, "netif");
    ESP_RETURN_ON_ERROR(esp_event_loop_create_default(), TAG, "event loop");
    esp_netif_t *netif = esp_netif_create_default_wifi_sta();
    esp_netif_set_hostname(netif, "parcelbox");

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_RETURN_ON_ERROR(esp_wifi_init(&cfg), TAG, "wifi init");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event_handler, NULL), TAG, "evt");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event_handler, NULL), TAG, "evt");

    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), TAG, "mode");
    ESP_RETURN_ON_ERROR(wifi_apply(0), TAG, "config");
    ESP_RETURN_ON_ERROR(esp_wifi_start(), TAG, "start");
    esp_wifi_set_ps(WIFI_PS_NONE);

    if (mdns_init() == ESP_OK) {
        mdns_hostname_set("parcelbox");
        mdns_instance_name_set("Smart Parcel Box");
        mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);
    } else {
        ESP_LOGW(TAG, "mDNS init failed");
    }
    ESP_LOGI(TAG, "Connecting to SSID '%s'", s_nets[0].ssid);
    return ESP_OK;
}

/* ---------------- Wi-Fi fallback ---------------- */

/* Drop a stale /ui screen so the connection status can be shown. */
static void net_screen_reset(void)
{
    if (bsp_display_lock(1000)) {
        s_ui_owned = false;
        ui_alert(false);
        face_set(FACE_IDLE);
        ui_mode("idle");
        ui_layout();
        bsp_display_unlock();
    }
}

static void net_switch(int next)
{
    ESP_LOGW(TAG, "Switching Wi-Fi to '%s'", s_nets[next].ssid);
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(500)); /* let the disconnect event arrive first */
    ST_LOCK();
    strcpy(s_st.ip, "no wifi");
    ST_UNLOCK();
    atomic_store(&s_net, next);
    esp_err_t err = wifi_apply(next);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Wi-Fi config failed: %s", esp_err_to_name(err));
    }
    atomic_store(&s_reconnect_req, false);
    err = esp_wifi_connect();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Wi-Fi connect failed: %s", esp_err_to_name(err));
        atomic_store(&s_reconnect_req, true);
    }
}

/* A network only counts once the laptop sends GET /state through it: guest networks may isolate
 * clients, so having an IP is not enough. Only this task reconnects or switches. */
static void wifi_manager_task(void *arg)
{
    const bool has_display = arg != NULL;
    const bool has_fallback = s_nets[1].ssid[0] != 0;
    bool reached = false;
    int64_t phase_us = esp_timer_get_time(); /* start of this search attempt */
    int64_t ip_us = 0;                       /* first IP in this attempt, 0 = none yet */
    int64_t retry_us = 0;                    /* pending reconnect time, 0 = none */
    char shown[128] = "";

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(250));
        char ip[20];
        int64_t last_state_us;
        ST_LOCK();
        strcpy(ip, s_st.ip);
        last_state_us = s_last_state_us;
        ST_UNLOCK();
        const int64_t now = esp_timer_get_time();
        const bool has_ip = strcmp(ip, "no wifi") != 0;

        if (atomic_exchange(&s_reconnect_req, false) && !retry_us) {
            retry_us = now + 1000000;
        }
        if (retry_us && now >= retry_us) {
            retry_us = 0;
            if (!has_ip && esp_wifi_connect() != ESP_OK) {
                retry_us = now + 1000000;
            }
        }
        if (has_ip && !ip_us) {
            ip_us = now;
        }

        bool restart = false; /* begin a new search attempt */
        if (reached) {
            if (now - last_state_us >= NET_LOST_US) {
                ESP_LOGW(TAG, "No /state for 60 s, searching again");
                reached = false;
                restart = true;
            }
        } else if (has_ip && last_state_us > phase_us) {
            reached = true;
            ESP_LOGI(TAG, "Laptop reached us on '%s'", s_nets[atomic_load(&s_net)].ssid);
        } else if (has_fallback) {
            restart = ip_us ? now - ip_us >= NET_NO_LAPTOP_US : now - phase_us >= NET_NO_IP_US;
        }

        if (restart) {
            if (has_fallback) {
                net_switch(!atomic_load(&s_net));
                retry_us = 0;
            }
            phase_us = esp_timer_get_time();
            ip_us = 0;
            if (has_display) {
                net_screen_reset();
                shown[0] = 0;
            }
            continue;
        }

        const char *net = net_name(atomic_load(&s_net));
        char sub[128];
        if (reached && has_ip) {
            snprintf(sub, sizeof(sub), "Connected (%.16s)\nhttp://%s\nparcelbox.local", net, ip);
        } else if (has_ip) {
            snprintf(sub, sizeof(sub), "Trying %.16s...\nWaiting for laptop %s", net, ip);
        } else {
            snprintf(sub, sizeof(sub), "Trying %.16s...", net);
        }
        /* never overwrite a screen set by POST /ui */
        if (has_display && strcmp(sub, shown) != 0 && bsp_display_lock(1000)) {
            if (!s_ui_owned) {
                ui_set("Parcel Box", sub);
            }
            strcpy(shown, sub);
            bsp_display_unlock();
        }
    }
}

/* ---------------- Camera ---------------- */

static mosaico_camera_handle_t s_camera;
static jpeg_encoder_handle_t s_jpeg_enc;
static uint8_t *s_jpeg_buf;
static size_t s_jpeg_cap;
static SemaphoreHandle_t s_frame_lock;

static void camera_task(void *arg)
{
    (void)arg;
    mosaico_camera_config_t config = MOSAICO_CAMERA_DEFAULT_CONFIG();
    config.pixel_format = V4L2_PIX_FMT_UYVY;
    for (int attempt = 0;; attempt++) {
        esp_err_t ret = mosaico_camera_new(&config, &s_camera);
        if (ret == ESP_OK) {
            ret = mosaico_camera_open(s_camera);
        }
        if (ret == ESP_OK) {
            ret = mosaico_camera_start_stream(s_camera);
        }
        if (ret == ESP_OK) {
            break;
        }
        if (s_camera) {
            if (mosaico_camera_del(s_camera) == ESP_OK) {
                s_camera = NULL;
            } else {
                ESP_LOGE(TAG, "Camera cleanup failed; giving up");
                vTaskDelete(NULL);
            }
        }
        if (attempt % 10 == 0) {
            ESP_LOGW(TAG, "Camera not ready: %s (retrying)", esp_err_to_name(ret));
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }

    mosaico_camera_info_t info = {0};
    const jpeg_encode_memory_alloc_cfg_t mem = {.buffer_direction = JPEG_ENC_ALLOC_OUTPUT_BUFFER};
    const jpeg_encode_engine_cfg_t eng = {.timeout_ms = JPEG_TIMEOUT_MS};
    if (mosaico_camera_get_info(s_camera, &info) != ESP_OK ||
        !(s_jpeg_buf = jpeg_alloc_encoder_mem(info.frame_buffer_size, &mem, &s_jpeg_cap)) ||
        jpeg_new_encoder_engine(&eng, &s_jpeg_enc) != ESP_OK) {
        ESP_LOGE(TAG, "JPEG encoder init failed");
        vTaskDelete(NULL);
    }
    ST_LOCK();
    s_st.camera = true;
    ST_UNLOCK();
    ESP_LOGI(TAG, "Camera ready");
    vTaskDelete(NULL);
}

static esp_err_t capture_jpeg(size_t *jpeg_size)
{
    mosaico_camera_frame_t frame = {0};
    ESP_RETURN_ON_ERROR(mosaico_camera_get_frame(s_camera, &frame), TAG, "get frame");
    esp_err_t err = ESP_ERR_NOT_SUPPORTED;
    uint32_t encoded = 0;
    if (frame.pixel_format == V4L2_PIX_FMT_UYVY && frame.size) {
        const jpeg_encode_cfg_t cfg = {
            .height = frame.height,
            .width = frame.width,
            .src_type = JPEG_ENCODE_IN_FORMAT_YUV422,
            .sub_sample = JPEG_DOWN_SAMPLING_YUV422,
            .image_quality = JPEG_QUALITY,
        };
        err = jpeg_encoder_process(s_jpeg_enc, &cfg, frame.data, frame.size, s_jpeg_buf, s_jpeg_cap, &encoded);
    }
    const esp_err_t rerr = mosaico_camera_return_frame(s_camera, &frame);
    ESP_RETURN_ON_ERROR(err, TAG, "JPEG encode");
    ESP_RETURN_ON_ERROR(rerr, TAG, "return frame");
    *jpeg_size = encoded;
    return ESP_OK;
}

/* ---------------- live preview on the box screen ---------------- */

static inline uint16_t yuv565(int y, int u, int v)
{
    const int c = y - 16, d = u - 128, e = v - 128;
    int r = (298 * c + 409 * e + 128) >> 8;
    int g = (298 * c - 100 * d - 208 * e + 128) >> 8;
    int b = (298 * c + 516 * d + 128) >> 8;
    r = r < 0 ? 0 : r > 255 ? 255 : r;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    b = b < 0 ? 0 : b > 255 ? 255 : b;
    return (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
}

/* Mirrored like a selfie view, so moving the label feels natural. Only the preview is mirrored. */
static void preview_task(void *arg)
{
    (void)arg;
    uint16_t *buf[2] = {NULL, NULL};
    for (int i = 0; i < 2; i++) {
        buf[i] = heap_caps_malloc(PV_W * PV_H * 2, MALLOC_CAP_SPIRAM);
        if (!buf[i]) {
            ESP_LOGE(TAG, "No memory for preview");
            heap_caps_free(buf[0]);
            vTaskDelete(NULL);
        }
    }
    int idx = 0;
    while (true) {
        bool cam;
        ST_LOCK();
        cam = s_st.camera;
        ST_UNLOCK();
        if (!cam || !atomic_load(&s_preview_on) || xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(200)) != pdTRUE) {
            vTaskDelay(pdMS_TO_TICKS(60));
            continue;
        }
        bool ok = false;
        mosaico_camera_frame_t frame = {0};
        if (mosaico_camera_get_frame(s_camera, &frame) == ESP_OK) {
            if (frame.pixel_format == V4L2_PIX_FMT_UYVY && frame.size >= (size_t)frame.width * frame.height * 2) {
                const uint8_t *src = (const uint8_t *)frame.data;
                for (int y = 0; y < PV_H; y++) {
                    uint16_t *out = buf[idx] + y * PV_W;
                    for (int x = 0; x < PV_W; x++) {
                        /* turned to match how the module sits: screen x runs down the sensor, screen y across it */
                        const int sx = (((int)frame.width - (int)frame.height) / 2 + (PV_H - 1 - y) * (int)frame.height / PV_H) & ~1;
                        const int sy = (PV_W - 1 - x) * (int)frame.height / PV_W;
                        const uint8_t *px = src + ((size_t)sy * frame.width + sx) * 2;
                        out[x] = yuv565(px[1], px[0], px[2]);
                    }
                }
                ok = true;
            }
            mosaico_camera_return_frame(s_camera, &frame);
        }
        xSemaphoreGive(s_frame_lock);
        if (ok && bsp_display_lock(500)) {
            if (atomic_load(&s_preview_on)) {
                s_pv_dsc.header.magic = LV_IMAGE_HEADER_MAGIC;
                s_pv_dsc.header.cf = LV_COLOR_FORMAT_RGB565;
                s_pv_dsc.header.w = PV_W;
                s_pv_dsc.header.h = PV_H;
                s_pv_dsc.header.stride = PV_W * 2;
                s_pv_dsc.data = (const uint8_t *)buf[idx];
                s_pv_dsc.data_size = PV_W * PV_H * 2;
                lv_image_set_src(s_pv_img, &s_pv_dsc);
                lv_obj_remove_flag(s_pv_img, LV_OBJ_FLAG_HIDDEN);
                lv_obj_invalidate(s_pv_img);
                idx ^= 1;
            }
            bsp_display_unlock();
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

/* ---------------- speaker: 16 kHz mono PCM over TCP ---------------- */

#define SPK_PORT      3333
#define SPK_IN_BYTES  1024
#define SPK_UPSAMPLE  3 /* 16 kHz -> 48 kHz codec rate */
#define SPK_VOLUME    85

static int16_t s_spk_out[(SPK_IN_BYTES / 2) * SPK_UPSAMPLE * 2];

static void spk_play(esp_codec_dev_handle_t spk, const int16_t *in, int samples)
{
    static int16_t prev;
    int n = 0;
    for (int i = 0; i < samples; i++) {
        for (int k = 1; k <= SPK_UPSAMPLE; k++) {
            const int16_t v = (int16_t)(prev + (in[i] - prev) * k / SPK_UPSAMPLE);
            s_spk_out[n++] = v; /* left */
            s_spk_out[n++] = v; /* right */
        }
        prev = in[i];
    }
    esp_codec_dev_write(spk, s_spk_out, n * (int)sizeof(int16_t));
}

static void speaker_task(void *arg)
{
    (void)arg;
    esp_codec_dev_handle_t spk = bsp_audio_codec_speaker_init();
    esp_codec_dev_sample_info_t info = {.sample_rate = 48000, .bits_per_sample = 16, .channel = 2};
    if (!spk || esp_codec_dev_open(spk, &info) != ESP_CODEC_DEV_OK) {
        ESP_LOGE(TAG, "Speaker unavailable");
        vTaskDelete(NULL);
    }
    esp_codec_dev_set_out_vol(spk, SPK_VOLUME);

    /* two short beeps at boot = speaker works */
    static int16_t in[SPK_IN_BYTES / 2];
    for (int beep = 0; beep < 2; beep++) {
        for (int block = 0; block < 5; block++) {
            for (int i = 0; i < SPK_IN_BYTES / 2; i++) {
                in[i] = ((i / (beep ? 6 : 9)) & 1) ? 6000 : -6000;
            }
            spk_play(spk, in, SPK_IN_BYTES / 2);
        }
        memset(in, 0, sizeof(in));
        spk_play(spk, in, SPK_IN_BYTES / 2);
    }

    vTaskDelay(pdMS_TO_TICKS(3000)); /* let the network stack start */
    const int server = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(SPK_PORT), .sin_addr.s_addr = htonl(INADDR_ANY)};
    const int yes = 1;
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    if (server < 0 || bind(server, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(server, 1) != 0) {
        ESP_LOGE(TAG, "Speaker socket failed");
        vTaskDelete(NULL);
    }
    while (true) {
        const int client = accept(server, NULL, NULL);
        if (client < 0) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        const struct timeval tv = {.tv_sec = 60};
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        uint8_t *bytes = (uint8_t *)in;
        int have = 0;
        while (true) {
            const int got = recv(client, bytes + have, SPK_IN_BYTES - have, 0);
            if (got <= 0) {
                break;
            }
            have += got;
            const int whole = have & ~1;
            if (whole) {
                spk_play(spk, in, whole / 2);
                if (have > whole) {
                    bytes[0] = bytes[whole];
                }
                have -= whole;
            }
        }
        close(client);
    }
}

/* ---------------- Interaction module task ---------------- */

static void led_apply(mosaico_interact_handle_t h, bool flash_on)
{
    app_state_t st;
    ST_LOCK();
    st = s_st;
    ST_UNLOCK();
    mosaico_interact_rgb_t c = {0};
    switch (st.led_mode) {
    case LED_MODE_COLOR: {
        int b = st.brightness < 0 ? 100 : st.brightness;
        c.r = st.led_r * b / 100;
        c.g = st.led_g * b / 100;
        c.b = st.led_b * b / 100;
        break;
    }
    case LED_MODE_FLASH_RED:
        c.r = flash_on ? 255 : 0;
        break;
    case LED_MODE_AUTO: {
        /* brightness given -> use it; else darker room = brighter LEDs */
        int b = st.brightness >= 0 ? st.brightness : (100 - st.light);
        if (b < 10) {
            b = 10;
        }
        c.r = c.g = c.b = 255 * b / 100;
        break;
    }
    default:
        break;
    }
    esp_err_t ret = mosaico_interact_led_fill(h, c);
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "LED update failed: %s", esp_err_to_name(ret));
    }
}

static void interact_task(void *arg)
{
    (void)arg;
    mosaico_interact_handle_t h = NULL;
    mosaico_interact_config_t config = MOSAICO_INTERACT_DEFAULT_CONFIG();
    config.led_brightness = 255; /* scaling done in led_apply */
    mosaico_interact_info_t info = {0};
    uint32_t tick = 0;
    bool flash_on = false;
    int last_auto_light = -100;

    while (true) {
        if (!h) {
            esp_err_t ret = mosaico_interact_open(&config, &h);
            if (ret != ESP_OK) {
                if (h) {
                    mosaico_interact_close(h);
                    h = NULL;
                }
                vTaskDelay(pdMS_TO_TICKS(1000));
                continue;
            }
            if (mosaico_interact_get_info(h, &info) != ESP_OK) {
                mosaico_interact_close(h);
                h = NULL;
                continue;
            }
            ESP_LOGI(TAG, "Interaction module on slot %s", mosaico_module_mgr_slot_to_name(info.slot));
            ST_LOCK();
            s_st.interaction = true;
            ST_UNLOCK();
            atomic_store(&s_led_dirty, true);
        }

        if ((tick % 10) == 0) {
            mosaico_module_mgr_info_t module;
            if (mosaico_module_mgr_get_info(info.slot, &module) == ESP_OK &&
                module.presence == MOSAICO_MODULE_PRESENCE_ABSENT) {
                if (mosaico_interact_close(h) == ESP_OK) {
                    h = NULL;
                    ST_LOCK();
                    s_st.interaction = false;
                    s_st.pir = s_st.left = s_st.right = false;
                    ST_UNLOCK();
                    ESP_LOGW(TAG, "Interaction module removed");
                    continue;
                }
            }
        }

        /* inputs every 100 ms */
        if ((tick % 2) == 0) {
            mosaico_interact_inputs_t in;
            if (mosaico_interact_read_inputs(h, &in) == ESP_OK) {
                ST_LOCK();
                s_st.pir = in.motion_detected;
                s_st.left = in.left_pressed;
                s_st.right = in.right_pressed;
                s_st.light = in.light_level;
                s_st.light_raw = in.light_raw;
                ST_UNLOCK();
            }
        }

        /* LEDs */
        ST_LOCK();
        led_mode_t mode = s_st.led_mode;
        int light = s_st.light;
        ST_UNLOCK();
        bool dirty = atomic_exchange(&s_led_dirty, false);
        if (mode == LED_MODE_FLASH_RED) {
            /* 50 ms loop, toggle every 125 ms ~ 4 Hz blink */
            if ((tick % 5) == 0 || dirty) {
                flash_on = !flash_on;
                led_apply(h, flash_on);
            }
        } else if (dirty || (mode == LED_MODE_AUTO && abs(light - last_auto_light) >= 5)) {
            last_auto_light = light;
            led_apply(h, flash_on);
        }

        tick++;
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

/* ---------------- IMU task ---------------- */

static void imu_task(void *arg)
{
    (void)arg;
    const bsp_imu_config_t config = BSP_IMU_CONFIG_DEFAULT();
    if (bsp_imu_init() != ESP_OK || bsp_imu_start(&config) != ESP_OK) {
        ESP_LOGE(TAG, "IMU init failed");
        vTaskDelete(NULL);
    }
    vTaskDelay(pdMS_TO_TICKS(100));

    float fx = 0, fy = 0, fz = 1; /* low-pass filtered gravity */
    float rx = 0, ry = 0, rz = 1; /* reference ("closed") */
    float prev_mag = 1.0f;
    bool have_ref = false;
    int64_t shake_cool_until = 0;
    int samples = 0;

    ST_LOCK();
    s_st.imu_ok = true;
    ST_UNLOCK();

    TickType_t last_wake = xTaskGetTickCount();
    while (true) {
        float ax, ay, az;
        if (bsp_imu_get_accel(&ax, &ay, &az) == ESP_OK) {
            const float mag = sqrtf(ax * ax + ay * ay + az * az);
            const int64_t now = esp_timer_get_time();
            if ((fabsf(mag - prev_mag) >= SHAKE_DELTA_G || mag >= 1.0f + SHAKE_DELTA_G) && now >= shake_cool_until) {
                ST_LOCK();
                s_st.shake_latched = true;
                s_st.shake_count++;
                ST_UNLOCK();
                shake_cool_until = now + 600000;
                ESP_LOGI(TAG, "Shake! |a|=%.2f", mag);
            }
            prev_mag = mag;

            if (samples == 0) {
                fx = ax, fy = ay, fz = az;
            } else {
                const float k = 0.2f;
                fx += k * (ax - fx);
                fy += k * (ay - fy);
                fz += k * (az - fz);
            }
            samples++;

            /* capture reference after ~0.5 s at boot, or on /calibrate */
            if ((!have_ref && samples >= 12) || atomic_exchange(&s_calibrate_req, false)) {
                rx = fx, ry = fy, rz = fz;
                have_ref = true;
                ESP_LOGI(TAG, "IMU reference set: %.2f %.2f %.2f", rx, ry, rz);
            }

            if (have_ref) {
                const float nf = sqrtf(fx * fx + fy * fy + fz * fz);
                const float nr = sqrtf(rx * rx + ry * ry + rz * rz);
                float tilt = 0;
                if (nf > 0.1f && nr > 0.1f) {
                    float c = (fx * rx + fy * ry + fz * rz) / (nf * nr);
                    c = c > 1.0f ? 1.0f : (c < -1.0f ? -1.0f : c);
                    tilt = acosf(c) * 180.0f / (float)M_PI;
                }
                ST_LOCK();
                s_st.tilt_deg = tilt;
                ST_UNLOCK();
            }
        }
        xTaskDelayUntil(&last_wake, pdMS_TO_TICKS(IMU_PERIOD_MS));
    }
}

/* ---------------- AI button ---------------- */

static button_handle_t s_ai_btn;

static void ai_btn_cb(void *handle, void *user)
{
    (void)handle;
    (void)user;
    ST_LOCK();
    s_st.ai_presses++;
    ST_UNLOCK();
}

static void ai_button_init(void)
{
    button_handle_t btns[BSP_BUTTON_NUM] = {0};
    int cnt = 0;
    if (bsp_iot_button_create(btns, &cnt, BSP_BUTTON_NUM) != ESP_OK || cnt < 1) {
        ESP_LOGW(TAG, "AI button unavailable");
        return;
    }
    s_ai_btn = btns[BSP_BUTTON_AI];
    iot_button_register_cb(s_ai_btn, BUTTON_PRESS_DOWN, NULL, ai_btn_cb, NULL);
}

/* ---------------- vibration ---------------- */

static atomic_int s_vibrate_ms;

static void motor_task(void *arg)
{
    (void)arg;
    bool ok = bsp_motor_init() == ESP_OK;
    if (!ok) {
        ESP_LOGW(TAG, "Motor unavailable");
    }
    while (true) {
        int ms = atomic_exchange(&s_vibrate_ms, 0);
        if (ms > 0 && ok) {
            if (ms > 3000) {
                ms = 3000;
            }
            bsp_motor_set(true);
            vTaskDelay(pdMS_TO_TICKS(ms));
            bsp_motor_set(false);
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

/* ---------------- tiny flat-JSON helpers ---------------- */

/* Find "key": and return pointer to the value start, or NULL. */
static const char *json_find(const char *json, const char *key)
{
    char pat[40];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    while (p) {
        const char *q = p + strlen(pat);
        while (isspace((unsigned char)*q)) {
            q++;
        }
        if (*q == ':') {
            q++;
            while (isspace((unsigned char)*q)) {
                q++;
            }
            return q;
        }
        p = strstr(p + 1, pat);
    }
    return NULL;
}

static bool json_get_str(const char *json, const char *key, char *out, size_t out_len)
{
    const char *p = json_find(json, key);
    if (!p || *p != '"') {
        return false;
    }
    p++;
    size_t n = 0;
    while (*p && *p != '"' && n + 1 < out_len) {
        if (*p == '\\' && p[1]) {
            p++;
            char c = *p;
            out[n++] = (c == 'n') ? '\n' : c;
            p++;
            continue;
        }
        out[n++] = *p++;
    }
    out[n] = 0;
    return true;
}

static bool json_get_int(const char *json, const char *key, int *out)
{
    const char *p = json_find(json, key);
    if (!p || !(isdigit((unsigned char)*p) || *p == '-')) {
        return false;
    }
    *out = (int)strtol(p, NULL, 10);
    return true;
}

static bool parse_hex_color(const char *s, uint32_t *out)
{
    if (s[0] == '#') {
        s++;
    }
    if (strlen(s) != 6) {
        return false;
    }
    char *end;
    unsigned long v = strtoul(s, &end, 16);
    if (*end) {
        return false;
    }
    *out = (uint32_t)v;
    return true;
}

/* ---------------- HTTP ---------------- */

static void cors(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type");
}

static esp_err_t handle_options(httpd_req_t *req)
{
    cors(req);
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, NULL, 0);
}

static esp_err_t handle_state(httpd_req_t *req)
{
    app_state_t st;
    ST_LOCK();
    st = s_st;
    s_st.shake_latched = false; /* latched since last read */
    s_last_state_us = esp_timer_get_time(); /* proves the laptop can reach us */
    ST_UNLOCK();
    bool ai = s_ai_btn ? (iot_button_get_key_level(s_ai_btn) != 0) : false;

    char buf[640];
    snprintf(buf, sizeof(buf),
             "{\"pir\":%s,\"light\":%d,\"light_raw\":%d,\"tilt_deg\":%.1f,\"flap_open\":%s,"
             "\"shake\":%s,\"shake_count\":%lu,"
             "\"buttons\":{\"left\":%s,\"right\":%s,\"ai\":%s},\"ai_presses\":%lu,\"no_presses\":%lu,"
             "\"camera\":%s,\"interaction\":%s,\"imu\":%s,\"ip\":\"%s\",\"uptime_ms\":%llu}",
             st.pir ? "true" : "false", st.light, st.light_raw, st.tilt_deg,
             (st.imu_ok && st.tilt_deg > CONFIG_PARCEL_FLAP_OPEN_DEG) ? "true" : "false",
             st.shake_latched ? "true" : "false", (unsigned long)st.shake_count,
             st.left ? "true" : "false", st.right ? "true" : "false", ai ? "true" : "false",
             (unsigned long)st.ai_presses, (unsigned long)st.no_presses, st.camera ? "true" : "false", st.interaction ? "true" : "false",
             st.imu_ok ? "true" : "false", st.ip, (unsigned long long)(esp_timer_get_time() / 1000));
    cors(req);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_send(req, buf, HTTPD_RESP_USE_STRLEN);
}

static esp_err_t handle_jpg(httpd_req_t *req)
{
    cors(req);
    bool cam;
    ST_LOCK();
    cam = s_st.camera;
    ST_UNLOCK();
    if (!cam) {
        httpd_resp_set_status(req, "503 Service Unavailable");
        return httpd_resp_send(req, "camera not ready", HTTPD_RESP_USE_STRLEN);
    }
    if (xSemaphoreTake(s_frame_lock, pdMS_TO_TICKS(3000)) != pdTRUE) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "busy");
        return ESP_FAIL;
    }
    size_t len = 0;
    /* Drop one stale buffered frame so the image is fresh. */
    capture_jpeg(&len);
    esp_err_t err = capture_jpeg(&len);
    if (err != ESP_OK) {
        xSemaphoreGive(s_frame_lock);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "capture failed");
        return ESP_FAIL;
    }
    httpd_resp_set_type(req, "image/jpeg");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    err = httpd_resp_send(req, (const char *)s_jpeg_buf, len);
    xSemaphoreGive(s_frame_lock);
    return err;
}

static esp_err_t handle_calibrate(httpd_req_t *req)
{
    atomic_store(&s_calibrate_req, true);
    cors(req);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t handle_ui(httpd_req_t *req)
{
    cors(req);
    char body[768];
    int total = req->content_len;
    if (total <= 0 || total >= (int)sizeof(body)) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad body length");
        return ESP_FAIL;
    }
    int got = 0;
    while (got < total) {
        int r = httpd_req_recv(req, body + got, total - got);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) {
            continue;
        }
        if (r <= 0) {
            return ESP_FAIL;
        }
        got += r;
    }
    body[got] = 0;

    char title[128], subtitle[160], led[16], screen[24];
    bool has_title = json_get_str(body, "title", title, sizeof(title));
    bool has_sub = json_get_str(body, "subtitle", subtitle, sizeof(subtitle));
    bool has_screen = json_get_str(body, "screen", screen, sizeof(screen));
    int brightness = -1, vib = 0;
    bool has_bright = json_get_int(body, "brightness", &brightness);
    bool has_vib = json_get_int(body, "vibrate_ms", &vib);

    char face_name[16];
    face_t face = FACE_INVALID;
    if (json_get_str(body, "face", face_name, sizeof(face_name))) {
        face = face_from_name(face_name);
    }
    if (face == FACE_INVALID && has_screen) {
        face = face_for_screen(screen);
    }
    if (has_screen) {
        ESP_LOGI(TAG, "/ui screen=%s face=%d", screen, (int)face);
    }
    if (bsp_display_lock(1000)) {
        /* subtitle omitted -> clear it, so stale text never lingers */
        /* "color" is ignored: the background always matches the face GIFs */
        ui_set(has_title ? title : NULL, has_sub ? subtitle : (has_title ? "" : NULL));
        face_set(face);
        if (has_screen) {
            ui_mode(screen);
        }
        if (face != FACE_INVALID || has_screen) {
            ui_alert(face == FACE_ANGRY || (has_screen && strcmp(screen, "alarm") == 0));
        }
        ui_layout(); /* face / preview may have changed */
        if (has_title || has_sub || has_screen || face != FACE_INVALID) {
            s_ui_owned = true;
        }
        bsp_display_unlock();
    }

    if (has_bright) {
        if (brightness < 0) {
            brightness = 0;
        }
        if (brightness > 100) {
            brightness = 100;
        }
        bsp_display_brightness_set(brightness < 10 ? 10 : brightness);
    }

    ST_LOCK();
    if (has_bright) {
        s_st.brightness = brightness;
    }
    if (json_get_str(body, "led", led, sizeof(led))) {
        uint32_t lc;
        if (strcmp(led, "off") == 0) {
            s_st.led_mode = LED_MODE_OFF;
        } else if (strcmp(led, "flash_red") == 0) {
            s_st.led_mode = LED_MODE_FLASH_RED;
        } else if (strcmp(led, "auto") == 0) {
            s_st.led_mode = LED_MODE_AUTO;
        } else if (parse_hex_color(led, &lc)) {
            s_st.led_mode = LED_MODE_COLOR;
            s_st.led_r = (lc >> 16) & 0xFF;
            s_st.led_g = (lc >> 8) & 0xFF;
            s_st.led_b = lc & 0xFF;
        }
    } else if (s_st.led_mode == LED_MODE_FLASH_RED) {
        /* flash_red only lasts until the next /ui */
        s_st.led_mode = LED_MODE_OFF;
    }
    ST_UNLOCK();
    atomic_store(&s_led_dirty, true);

    if (has_vib && vib > 0) {
        atomic_store(&s_vibrate_ms, vib);
    }

    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, "{\"ok\":true}", HTTPD_RESP_USE_STRLEN);
}

static esp_err_t http_server_start(void)
{
    httpd_handle_t http = NULL;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.lru_purge_enable = true;
    config.max_open_sockets = 7;
    config.stack_size = 8192;
    config.max_uri_handlers = 12;
    config.uri_match_fn = httpd_uri_match_wildcard;
    ESP_RETURN_ON_ERROR(httpd_start(&http, &config), TAG, "httpd start");

    const httpd_uri_t uris[] = {
        {.uri = "/state", .method = HTTP_GET, .handler = handle_state},
        {.uri = "/jpg", .method = HTTP_GET, .handler = handle_jpg},
        {.uri = "/calibrate", .method = HTTP_POST, .handler = handle_calibrate},
        {.uri = "/calibrate", .method = HTTP_GET, .handler = handle_calibrate},
        {.uri = "/ui", .method = HTTP_POST, .handler = handle_ui},
        {.uri = "/*", .method = HTTP_OPTIONS, .handler = handle_options},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) {
        ESP_RETURN_ON_ERROR(httpd_register_uri_handler(http, &uris[i]), TAG, "register %s", uris[i].uri);
    }
    return ESP_OK;
}

/* ---------------- main ---------------- */

void app_main(void)
{
    ESP_LOGW(TAG, "=== PARCEL BOX BOOT ===");
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    bsp_display_config_t display_config = BSP_DISPLAY_DEFAULT_CONFIG();
    lv_display_t *display = bsp_display_start_with_config(&display_config);
    if (display && bsp_display_lock(-1)) {
        ui_create();
        bsp_display_unlock();
        xTaskCreate(status_task, "status", 4096, NULL, 3, NULL);
    } else {
        ESP_LOGE(TAG, "Display init failed");
    }

    s_frame_lock = xSemaphoreCreateMutex();
    if (display) {
        xTaskCreate(preview_task, "preview", 4096, NULL, 3, NULL);
    }
    ai_button_init();
    xTaskCreate(speaker_task, "speaker", 6144, NULL, 6, NULL);
    xTaskCreate(motor_task, "motor", 3072, NULL, 4, NULL);
    xTaskCreate(imu_task, "imu", 4096, NULL, 5, NULL);
    xTaskCreate(interact_task, "interact", 4096, NULL, 5, NULL);
#ifndef PARCEL_DEBUG_NO_CAMERA
    xTaskCreate(camera_task, "camera", 6144, NULL, 4, NULL);
#endif

    ESP_ERROR_CHECK(wifi_sta_start());
    ESP_ERROR_CHECK(http_server_start());

    xTaskCreate(wifi_manager_task, "wifi_mgr", 4096, display, 3, NULL);
}
