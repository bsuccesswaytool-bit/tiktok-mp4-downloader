# TikTok MP4 Downloader API

Backend API for downloading publicly accessible TikTok videos that the requester is authorized to download.

## Run
`npm install`
`npm start`

## Health
`GET /health`

## Download
`POST /api/download` with JSON:
```json
{ "urls": ["https://www.tiktok.com/@creator/video/1234567890"] }
```

Returns a ZIP containing numbered MP4 files. Supports 1–10 URLs per request. Each source file is limited to 200 MB. Private, restricted, login-gated, or otherwise unavailable videos are not bypassed.

Only use content you own or have permission to download and reuse. Respect TikTok's terms and creators' rights.
