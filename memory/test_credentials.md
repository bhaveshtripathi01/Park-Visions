# Test Credentials Notes

- Auth testing is performed using dynamically created users via `/api/auth/register`.
- Password format used in automated tests: `Password1`.
- No external API keys are required for camera AI flow tests.
- Camera tests validate both:
  - Webcam source (`source_type=webcam`, `device_index=0`)
  - External stream source (`source_type=ip`, `stream_url=<rtsp/http/mjpeg>`)
