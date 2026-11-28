# Face GIFs: use the real assets from ../../assets/faces/device/<name>.gif when present,
# else the tiny placeholders in main/faces/ (firmware then falls back to a drawn face).
set(FACE_NAMES idle hungry chew happy angry love)
set(FACE_GIFS "")
foreach(n ${FACE_NAMES})
    set(real "${CMAKE_CURRENT_LIST_DIR}/../../assets/faces/device/${n}.gif")
    if(EXISTS "${real}")
        list(APPEND FACE_GIFS "${real}")
    else()
        list(APPEND FACE_GIFS "${CMAKE_CURRENT_LIST_DIR}/faces/${n}.gif")
    endif()
endforeach()

idf_component_register(
    SRCS "main.c" "face.c"
    INCLUDE_DIRS "."
    EMBED_FILES ${FACE_GIFS}
    PRIV_REQUIRES
        esp_wifi
        esp_http_server
        nvs_flash
        esp_netif
        esp_event
        esp_timer
        esp_driver_jpeg
        lwip
)

