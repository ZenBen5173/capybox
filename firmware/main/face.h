#pragma once

#include <stdbool.h>
#include "lvgl.h"

typedef enum {
    FACE_IDLE = 0,
    FACE_HUNGRY,
    FACE_CHEW,
    FACE_HAPPY,
    FACE_ANGRY,
    FACE_LOVE,
    FACE_DONE, /* chew for 2 s, then happy */
    FACE_INVALID,
} face_t;

/* All functions must be called with the display lock held. */
void face_create(lv_obj_t *parent);
void face_set(face_t face);
bool face_is_gif(void); /* true = GIF showing, false = drawn face */
face_t face_from_name(const char *name);   /* FACE_INVALID if unknown */
face_t face_for_screen(const char *screen); /* FACE_INVALID if unknown */
