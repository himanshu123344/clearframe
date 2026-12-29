# ClearFrame

Sharp (no-blur) watermark remover for videos, running entirely in the browser.

**Live:** https://himanshu123344.github.io/clearframe/

## Methods
- **Un-blend**: for semi-transparent watermarks. Estimates the overlay from many frames and reverses it, recovering the pixels underneath. Needs a moving picture behind the logo.
- **Smart Fill**: for solid logos and text. Detects the watermark pixels and rebuilds them by copying real texture from around them.
- **Clone Patch**: you choose the area to copy from.

## Export
Original resolution and frame rate, H.264 MP4 (VP9 WebM where H.264 encoding is unavailable). Audio is copied without re-encoding where the format allows.
Needs a browser with WebCodecs: current Chrome, Edge or Safari.

## Limits
- The watermark must stay in one position. Moving watermarks are not supported.
- Large opaque logos over detailed scenes can leave visible traces.

## Run locally
    npx serve .

## Use responsibly
Only remove watermarks from videos you own or have permission to edit.

Uses [Mediabunny](https://mediabunny.dev) (MPL-2.0, see `vendor/mediabunny.LICENSE`).
