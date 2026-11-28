# Parcel Muncher face sources

Character: capybara. The 5 capybara images were supplied by the user (webp).
Originals are in `capy/` (`2.webp` ... `6.webp`). Hackathon demo use.

| State  | Source        | Notes |
|--------|---------------|-------|
| idle   | `capy/2.webp` | eating watermelon, animated (30 frames) |
| hungry | `capy/3.webp` | eating pizza, animated (56 frames) |
| chew   | `capy/5.webp` | eating ramen, still image |
| happy  | `capy/6.webp` | eating taco, animated (34 frames) |
| angry  | `capy/4.webp` | grumpy with book, still image (book stack kept) |
| love   | `capy/2.webp` | watermelon again + small pink hearts drawn on |

Processing: caption text cropped off the top, then background removed with
[rembg](https://github.com/danielgatis/rembg) (`isnet-anime` model), cropped to the
character and centred with padding. GIF transparency (1-bit; transparent index 0).

Device set (`device/`): 240x240, <= 64 colours, no dither, frames thinned
(every 2nd/3rd) to stay < 250 KB.
Web set (`server/public/faces/`): 320x320, 256 colours, all frames, 100 ms/frame.

Previous set (Cookie Monster GIFs from Giphy) was replaced.
