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
# Pre-roll ad (preroll.test.mjs): 8 s, tones at 1.5 / 4.5 s of pitches the beeps don't use
# (2100 / 2500 Hz), so the fake ASR tells the ad ("ad 1", "ad 2") from the video.
rm -rf preroll && mkdir preroll
A='between(t,1.5,1.9)*2100+between(t,4.5,4.9)*2500'
ffmpeg -loglevel error -f lavfi -i "aevalsrc='0.5*sin(2*PI*t*($A))':s=44100:d=8" \
  -c:a aac -b:a 48k -ac 1 -ar 44100 -vn \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "preroll/seg%d.m4s" preroll/index.m3u8
du -sh preroll
# YouTube-like audio (itag 251): WebM/Opus with ~10 s Clusters, split into init.webm (EBML
# header + Segment head up to the first Cluster) + one seg<N>.webm per Cluster.
# mse-chunked.test.mjs appends each Cluster in 16 KiB pieces, as YouTube does.
rm -rf webm && mkdir webm
ffmpeg -loglevel error -f lavfi -i "sine=frequency=440:duration=25" -c:a libopus -b:a 32k -ac 1 -vn \
  -f webm -cluster_time_limit 10000 -cluster_size_limit 10000000 webm/full.webm
node -e '
const fs = require("fs");
const b = fs.readFileSync("webm/full.webm");
const vint = (p, keepMarker) => {
  let len = 1;
  while (!(b[p] & (0x80 >> (len - 1)))) len += 1;
  let v = keepMarker ? b[p] : b[p] & (0xff >> len);
  for (let i = 1; i < len; i += 1) v = v * 256 + b[p + i];
  return { v, end: p + len };
};
const el = (p) => { const id = vint(p, true); const size = vint(id.end, false); return { id: id.v, data: size.end, end: size.end + size.v }; };
let p = el(el(0).end).data; // first child of the Segment
let n = 0;
for (; p < b.length; p = el(p).end) {
  const e = el(p);
  if (e.id !== 0x1f43b675) continue;
  if (n === 0) fs.writeFileSync("webm/init.webm", b.subarray(0, p));
  fs.writeFileSync(`webm/seg${n++}.webm`, b.subarray(p, e.end));
}
'
rm webm/full.webm
du -sh webm
# podcast-long.mp3 in the other plain-file formats (the .m4a keeps its index at the end, ffmpeg's default).
ffmpeg -loglevel error -y -i podcast-long.mp3 -c:a aac -b:a 32k podcast-long.m4a
ffmpeg -loglevel error -y -i podcast-long.mp3 -c:a libopus -b:a 24k podcast-long.opus
ffmpeg -loglevel error -y -i podcast-long.mp3 -c:a libvorbis -q:a 0 podcast-long.ogg ||
  ffmpeg -loglevel error -y -i podcast-long.mp3 -c:a vorbis -strict -2 -ac 2 podcast-long.ogg
# jump-edges.test.mjs: 22 s, 1 s tones at 7.5 s (across the 8 s segment boundary) and 18.5 s.
rm -rf edges && mkdir edges
ffmpeg -loglevel error -f lavfi -i "aevalsrc='0.5*(between(t,7.5,8.5)*sin(2*PI*900*t)+between(t,18.5,19.5)*sin(2*PI*1700*t))':s=44100:d=22" \
  -c:a aac -b:a 64k -ac 1 -vn -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "edges/seg%d.m4s" edges/index.m3u8
