function streamSeconds(stream) {
  const duration = Number(stream?.duration);
  if (Number.isFinite(duration) && duration > 0) return duration;
  const tag = Object.entries(stream?.tags || {}).find(([key]) => key.toUpperCase() === 'DURATION')?.[1];
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(tag || ''));
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

// Container duration alone can describe the longer audio stream. Compare the
// individual tracks before accepting a downloaded audiovisual file.
export function incompleteTrackCoverage(probe) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = streams.find(stream => stream.codec_type === 'audio');
  if (!video || !audio) return null;
  const videoSeconds = streamSeconds(video);
  const audioSeconds = streamSeconds(audio);
  if (!videoSeconds || !audioSeconds) return null;
  const tolerance = Math.max(2, Math.min(5, Math.max(videoSeconds, audioSeconds) * 0.01));
  return Math.abs(videoSeconds - audioSeconds) > tolerance ? { videoSeconds, audioSeconds } : null;
}
