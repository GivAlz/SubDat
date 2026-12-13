#!/bin/sh
# Regenerates the MSE fixtures: separate fMP4 video and audio renditions, split into an
# init segment + 2 s media segments, the way an HLS/DASH player (hls.js, dash.js) feeds MSE.
# Requires ffmpeg. Run from anywhere: sh tests/e2e/fixtures/generate.sh
set -e
cd "$(dirname "$0")"
rm -rf video audio && mkdir video audio
ffmpeg -loglevel error -f lavfi -i "testsrc=size=320x180:rate=15:duration=12" \
  -c:v libx264 -profile:v baseline -level 3.0 -pix_fmt yuv420p -b:v 60k -g 30 -keyint_min 30 -sc_threshold 0 -an \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "video/seg%d.m4s" video/index.m3u8
ffmpeg -loglevel error -f lavfi -i "sine=frequency=440:duration=12" \
  -c:a aac -b:a 48k -ac 1 -ar 44100 -vn \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "audio/seg%d.m4s" audio/index.m3u8
du -sh video audio
# Beeps: silence with 0.4 s tones at 3.0 / 7.5 / 12.5 / 18.5 s, each a distinct pitch
# (500 / 900 / 1300 / 1700 Hz) so a fake ASR server can tell which beep it heard from the
# audio alone. Audio-only fMP4, 2 s segments (subtitle-timing.test.mjs).
rm -rf beeps && mkdir beeps
B='between(t,3,3.4)*500+between(t,7.5,7.9)*900+between(t,12.5,12.9)*1300+between(t,18.5,18.9)*1700'
ffmpeg -loglevel error -f lavfi -i "aevalsrc='0.5*sin(2*PI*t*($B))':s=44100:d=22" \
  -c:a aac -b:a 48k -ac 1 -ar 44100 -vn \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "beeps/seg%d.m4s" beeps/index.m3u8
du -sh beeps
