export function channelAvatarSelect(videoAlias = 'v') {
  return `COALESCE(
    NULLIF(trim(${videoAlias}.avatar), ''),
    (SELECT NULLIF(trim(c.avatar), '') FROM channels c
      WHERE trim(${videoAlias}.channel_key) <> ''
        AND lower(trim(c.channel_key, '/')) = lower(trim(${videoAlias}.channel_key, '/'))
        AND trim(c.avatar) <> '' LIMIT 1),
    (SELECT NULLIF(trim(s.avatar), '') FROM subscriptions s
      WHERE trim(${videoAlias}.channel_key) <> ''
        AND lower(trim(s.channel_key, '/')) = lower(trim(${videoAlias}.channel_key, '/'))
        AND trim(s.avatar) <> '' LIMIT 1),
    (SELECT NULLIF(trim(other.avatar), '') FROM videos other
      WHERE trim(${videoAlias}.channel_key) <> '' AND other.video_id <> ${videoAlias}.video_id
        AND lower(trim(other.channel_key, '/')) = lower(trim(${videoAlias}.channel_key, '/'))
        AND trim(other.avatar) <> '' ORDER BY other.last_seen DESC LIMIT 1),
    ''
  )`;
}
