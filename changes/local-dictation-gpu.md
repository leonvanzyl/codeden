---
section: added
---

- **Local dictation on your graphics card.** Local (Whisper) now runs on the graphics card: Metal on Apple silicon, and on Windows and Linux any card with a Vulkan driver (NVIDIA, AMD, Intel). Phrases come back in a fraction of a second instead of seconds. CodeDen checks each model once in a separate process and falls back to the processor when there is no usable card or the card fails. Settings shows where the model runs and how long a phrase takes.
- **Large v3 Turbo for local dictation.** A much more accurate Whisper model (547 MB, many languages) joins the picker. The model marked recommended is now the most accurate one that is fast enough on your machine, and first-run setup starts with it.
