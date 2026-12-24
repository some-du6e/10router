---
name: 10router-audio
description: Generate sound effects, ambience, instrumental music and speech clips via 10router /v1/audio/generations using ChatGPT Sound (cx/sound). Returns a stereo WAV. Use when the user wants a sound effect, background audio, a soundtrack or a music bed.
---

# 10router — Audio Generation (ChatGPT Sound)

Requires `TENROUTER_URL` (and `TENROUTER_KEY` if auth enabled). See https://raw.githubusercontent.com/some-du6e/10router/refs/heads/master/skills/10router/SKILL.md for setup.

Requires a connected **OpenAI Codex** account on a paid ChatGPT plan.

## Endpoint

`POST $TENROUTER_URL/v1/audio/generations`

| Field | Required | Notes |
|---|---|---|
| `model` | yes | `cx/sound` |
| `prompt` | yes, unless `transcript` is set | what the listener hears, with timing |
| `seconds` | no | 0.1 to 180, default 10 |
| `seed` | no | integer; reuse it to keep versions similar |
| `sections` | no | `[{ "start": 0, "end": 2, "description": "thunder" }]` |
| `transcript` | no | words to speak: `[{ "start": 0, "end": 2.5, "text": "Welcome home." }]` |
| `voice_id` | no | a Sound voice for the transcript |
| `caption_only_speech` | no | `true` to speak a transcript with no `voice_id` |
| `response_format` | no | `wav` (default, raw bytes) or `json` (`data[0].b64_json`) |

No singing, voice cloning, artist imitation or audio input. The request stays open until the clip is ready, which can take minutes, so give the client a long timeout. Turn off automatic retries. After a 502, a 504, a timeout or a dropped connection, the clip may already have been made, and sending again can make a second one. A 401 or 429 means nothing was started.

## Example

```bash
curl --fail -X POST "$TENROUTER_URL/v1/audio/generations" \
  -H "Authorization: Bearer $TENROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"cx/sound","prompt":"Soft rain on a tin roof, one distant thunder roll at 4 seconds","seconds":8}' \
  --output rain.wav
```
