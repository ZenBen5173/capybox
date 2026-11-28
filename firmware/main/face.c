/*
 * "Parcel Muncher" cartoon face drawn with plain LVGL objects.
 */

#include <string.h>
#include "face.h"

#define EYE_SIZE   110
#define PUPIL_SIZE 46
#define EYE_DX     100
#define EYE_DY     (-45)
#define MOUTH_DY   80

static lv_obj_t *s_face;
static lv_obj_t *s_eye[2];
static lv_obj_t *s_pupil[2];
static lv_obj_t *s_closed[2]; /* "^ ^" arcs */
static lv_obj_t *s_brow[2];
static lv_obj_t *s_mouth;
static lv_obj_t *s_smile;
static lv_timer_t *s_done_timer;

/* ---- embedded GIFs (EMBED_FILES in CMakeLists.txt) ---- */
#define FACE_GIF_SCALE   256  /* 256 = 1x; 512 = 2x */
#define GIF_TOP          4    /* inside s_face; leaves room for the text below */
#define GIF_MIN_REAL_LEN 1024 /* smaller = placeholder -> drawn face */

#define GIF_SYM(n)                                                        extern const uint8_t _binary_##n##_gif_start[] asm("_binary_" #n "_gif_start");     extern const uint8_t _binary_##n##_gif_end[] asm("_binary_" #n "_gif_end");
GIF_SYM(idle)
GIF_SYM(hungry)
GIF_SYM(chew)
GIF_SYM(happy)
GIF_SYM(angry)
GIF_SYM(love)

static const uint8_t *const s_gif_start[6] __attribute__((unused)) = {
    _binary_idle_gif_start, _binary_hungry_gif_start, _binary_chew_gif_start,
    _binary_happy_gif_start, _binary_angry_gif_start, _binary_love_gif_start,
};
static const uint8_t *const s_gif_end[6] __attribute__((unused)) = {
    _binary_idle_gif_end, _binary_hungry_gif_end, _binary_chew_gif_end,
    _binary_happy_gif_end, _binary_angry_gif_end, _binary_love_gif_end,
};
static lv_image_dsc_t s_gif_dsc[6] __attribute__((unused));
static lv_obj_t *s_gif;
static int s_gif_cur = -1;

/* Returns true if a real GIF is shown for this face (drawn face hidden). */
static bool gif_show(face_t face)
{
#if LV_USE_GIF
    int i = (face == FACE_DONE) ? FACE_CHEW : (int)face;
    if (i < 0 || i > 5) {
        return false;
    }
    const size_t len = (size_t)(s_gif_end[i] - s_gif_start[i]);
    if (len < GIF_MIN_REAL_LEN) {
        if (s_gif) {
            lv_obj_add_flag(s_gif, LV_OBJ_FLAG_HIDDEN);
        }
        return false;
    }
    if (!s_gif) {
        s_gif = lv_gif_create(s_face);
        lv_obj_remove_flag(s_gif, LV_OBJ_FLAG_CLICKABLE);
        lv_image_set_scale(s_gif, FACE_GIF_SCALE);
        /* Match the panel format: ARGB8888 blending showed as speckled noise on this board. */
        lv_gif_set_color_format(s_gif, LV_COLOR_FORMAT_RGB565);
    }
    if (s_gif_cur != i) {
        s_gif_dsc[i].header.magic = LV_IMAGE_HEADER_MAGIC;
        s_gif_dsc[i].data = s_gif_start[i];
        s_gif_dsc[i].data_size = len;
        lv_gif_set_src(s_gif, &s_gif_dsc[i]);
        s_gif_cur = i;
    }
    lv_obj_align(s_gif, LV_ALIGN_TOP_MID, 0, GIF_TOP);
    if (!lv_gif_is_loaded(s_gif)) {
        lv_obj_add_flag(s_gif, LV_OBJ_FLAG_HIDDEN);
        return false;
    }
    lv_obj_remove_flag(s_gif, LV_OBJ_FLAG_HIDDEN);
    return true;
#else
    (void)face;
    return false;
#endif
}

static const lv_point_precise_t s_brow_pts[2][2] = {
    {{0, 0}, {100, 36}},
    {{0, 36}, {100, 0}},
};

static lv_obj_t *make_box(lv_obj_t *parent, int w, int h, uint32_t color)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_size(o, w, h);
    lv_obj_set_style_radius(o, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(o, lv_color_hex(color), 0);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    return o;
}

static lv_obj_t *make_arc(lv_obj_t *parent, int size, int start, int end, int width)
{
    lv_obj_t *a = lv_arc_create(parent);
    lv_obj_set_size(a, size, size);
    lv_arc_set_bg_angles(a, start, end);
    lv_arc_set_value(a, 0);
    lv_obj_set_style_arc_width(a, width, LV_PART_MAIN);
    lv_obj_set_style_arc_color(a, lv_color_hex(0x111827), LV_PART_MAIN);
    lv_obj_set_style_arc_rounded(a, true, LV_PART_MAIN);
    lv_obj_set_style_arc_opa(a, LV_OPA_TRANSP, LV_PART_INDICATOR);
    lv_obj_set_style_bg_opa(a, LV_OPA_TRANSP, LV_PART_KNOB);
    lv_obj_set_style_pad_all(a, 0, LV_PART_KNOB);
    lv_obj_remove_flag(a, LV_OBJ_FLAG_CLICKABLE);
    return a;
}

static void show(lv_obj_t *o, bool on)
{
    if (on) {
        lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
    }
}

void face_create(lv_obj_t *parent)
{
    s_face = lv_obj_create(parent);
    lv_obj_remove_style_all(s_face);
    lv_obj_set_size(s_face, 440, 280);
    lv_obj_align(s_face, LV_ALIGN_TOP_MID, 0, 16);
    lv_obj_remove_flag(s_face, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);

    for (int i = 0; i < 2; i++) {
        const int dx = i == 0 ? -EYE_DX : EYE_DX;
        s_eye[i] = make_box(s_face, EYE_SIZE, EYE_SIZE, 0xFFFFFF);
        lv_obj_set_style_border_width(s_eye[i], 6, 0);
        lv_obj_set_style_border_color(s_eye[i], lv_color_hex(0x111827), 0);
        lv_obj_align(s_eye[i], LV_ALIGN_CENTER, dx, EYE_DY);
        s_pupil[i] = make_box(s_eye[i], PUPIL_SIZE, PUPIL_SIZE, 0x111827);
        lv_obj_align(s_pupil[i], LV_ALIGN_CENTER, i == 0 ? 10 : -10, 6);

        /* top half of a circle = closed happy eye "^" */
        s_closed[i] = make_arc(s_face, 100, 200, 340, 14);
        lv_obj_align(s_closed[i], LV_ALIGN_CENTER, dx, EYE_DY + 20);

        s_brow[i] = lv_line_create(s_face);
        lv_line_set_points(s_brow[i], s_brow_pts[i], 2);
        lv_obj_set_style_line_width(s_brow[i], 16, 0);
        lv_obj_set_style_line_color(s_brow[i], lv_color_hex(0x111827), 0);
        lv_obj_set_style_line_rounded(s_brow[i], true, 0);
        lv_obj_align(s_brow[i], LV_ALIGN_CENTER, dx + (i == 0 ? 5 : -5), EYE_DY - 80);
    }

    s_mouth = make_box(s_face, 80, 18, 0x111827);
    lv_obj_set_style_radius(s_mouth, 40, 0);
    lv_obj_align(s_mouth, LV_ALIGN_CENTER, 0, MOUTH_DY);

    /* bottom half of a circle = smile */
    s_smile = make_arc(s_face, 200, 20, 160, 16);
    lv_obj_align(s_smile, LV_ALIGN_CENTER, 0, MOUTH_DY - 50);

    face_set(FACE_IDLE);
}

static void mouth_height_cb(void *obj, int32_t v)
{
    lv_obj_set_height((lv_obj_t *)obj, v);
}

static void done_timer_cb(lv_timer_t *t)
{
    (void)t;
    s_done_timer = NULL; /* one-shot timer deletes itself */
    face_set(FACE_HAPPY);
}

void face_set(face_t face)
{
    if (!s_face || face == FACE_INVALID) {
        return;
    }
    lv_anim_delete(s_mouth, mouth_height_cb);
    if (s_done_timer) {
        lv_timer_delete(s_done_timer);
        s_done_timer = NULL;
    }

    bool open_eyes = true, closed = false, brows = false, smile = false, mouth = true;
    int eye_h = EYE_SIZE;
    uint32_t eye_color = 0xFFFFFF;
    bool pupils = true;
    int mw = 80, mh = 18;

    if (gif_show(face)) {
        open_eyes = closed = brows = smile = mouth = false;
        pupils = false;
        face = (face == FACE_DONE) ? FACE_DONE : FACE_INVALID; /* skip drawn styling + anim */
    }

    switch (face) {
    case FACE_IDLE:
        eye_h = 52; /* half-closed */
        mw = 70;
        mh = 16;
        break;
    case FACE_HUNGRY:
        mw = 200;
        mh = 120;
        break;
    case FACE_CHEW:
    case FACE_DONE:
        eye_h = 80;
        mw = 160;
        mh = 60;
        break;
    case FACE_HAPPY:
        open_eyes = false;
        closed = true;
        mouth = false;
        smile = true;
        break;
    case FACE_ANGRY:
        eye_h = 80;
        brows = true;
        mw = 170;
        mh = 16;
        break;
    case FACE_LOVE:
        eye_color = 0xF43F5E;
        pupils = false;
        mouth = false;
        smile = true;
        break;
    default:
        break;
    }

    for (int i = 0; i < 2; i++) {
        show(s_eye[i], open_eyes);
        lv_obj_set_height(s_eye[i], eye_h);
        lv_obj_set_style_bg_color(s_eye[i], lv_color_hex(eye_color), 0);
        show(s_pupil[i], pupils);
        show(s_closed[i], closed);
        show(s_brow[i], brows);
    }
    show(s_smile, smile);
    show(s_mouth, mouth);
    lv_obj_set_size(s_mouth, mw, mh);

    if ((face == FACE_CHEW || face == FACE_DONE) && mouth) {
        lv_anim_t a;
        lv_anim_init(&a);
        lv_anim_set_var(&a, s_mouth);
        lv_anim_set_exec_cb(&a, mouth_height_cb);
        lv_anim_set_values(&a, 20, 110);
        lv_anim_set_duration(&a, 160);
        lv_anim_set_reverse_duration(&a, 160);
        lv_anim_set_repeat_count(&a, LV_ANIM_REPEAT_INFINITE);
        lv_anim_start(&a);
    }
    if (face == FACE_DONE) {
        s_done_timer = lv_timer_create(done_timer_cb, 2000, NULL);
        lv_timer_set_repeat_count(s_done_timer, 1);
    }
}

bool face_is_gif(void)
{
    return s_gif && !lv_obj_has_flag(s_gif, LV_OBJ_FLAG_HIDDEN);
}

face_t face_from_name(const char *n)
{
    static const char *names[] = {"idle", "hungry", "chew", "happy", "angry", "love"};
    for (int i = 0; i < 6; i++) {
        if (strcmp(n, names[i]) == 0) {
            return (face_t)i;
        }
    }
    return FACE_INVALID;
}

face_t face_for_screen(const char *s)
{
    if (!strcmp(s, "idle") || !strcmp(s, "locked")) {
        return FACE_IDLE;
    }
    if (!strcmp(s, "wake") || !strcmp(s, "scan") || !strcmp(s, "drop") || !strcmp(s, "confirm")) {
        return FACE_HUNGRY;
    }
    if (!strcmp(s, "done")) {
        return FACE_DONE;
    }
    if (!strcmp(s, "mismatch") || !strcmp(s, "alarm")) {
        return FACE_ANGRY;
    }
    if (!strcmp(s, "unlocked") || !strcmp(s, "welcome")) {
        return FACE_LOVE;
    }
    return FACE_INVALID;
}
