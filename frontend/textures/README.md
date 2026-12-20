# Earth textures

The globe expects three equirectangular images in this folder:

| File | Content | Source |
|---|---|---|
| `earth-day.jpg` | Blue Marble (daytime surface) | NASA Visible Earth, Blue Marble collection: https://visibleearth.nasa.gov/collection/1484/blue-marble |
| `earth-night.jpg` | Black Marble (city lights) | NASA Earth Observatory, Night Lights: https://earthobservatory.nasa.gov/features/NightLights |
| `earth-water.png` | Water mask (white = ocean), used for sun glint | Derived from Blue Marble |

NASA imagery is generally not copyrighted and free to use with credit
("Imagery: NASA Visible Earth / NASA Earth Observatory"). See
https://www.nasa.gov/nasa-brand-center/images-and-media/ for NASA's media usage guidelines.

## Download

Convenient copies at a web-friendly resolution ship with the open-source
`three-globe` package (MIT). From the repository root:

```bash
curl -fL -o frontend/textures/earth-day.jpg   https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg
curl -fL -o frontend/textures/earth-night.jpg https://unpkg.com/three-globe/example/img/earth-night.jpg
curl -fL -o frontend/textures/earth-water.png https://unpkg.com/three-globe/example/img/earth-water.png
```

For higher resolution, download the originals from the NASA pages above and
save them under the same names (keep them at 8k or below for browser memory).

Without these files the globe still works: it shows a plain shaded sphere with
the day/night terminator, plus a notice.
