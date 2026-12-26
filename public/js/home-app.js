function normalizeChannelDisplay(value) {
        const normalized = String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/(?:\s*[·•]\s*)+$/u, '').replace(/\s+/g, ' ').trim();
        const words = normalized ? normalized.split(' ') : [];
        for (let phraseLength = 1; phraseLength <= Math.floor(words.length / 2); phraseLength++) {
          if (words.length % phraseLength !== 0) continue;
          const phrase = words.slice(0, phraseLength);
          if (phraseLength === 1 && phrase[0].length < 7) continue;
          if (words.every((word, index) => word.toLocaleLowerCase() === phrase[index % phraseLength].toLocaleLowerCase())) return phrase.join(' ');
        }
        return normalized;
      }
      const { createApp } = Vue;
      const cardTemplate = document.querySelector('#video-card-template').innerHTML;
      let shortsFeedOpenRequest = 0;
      let modeStatusPollInFlight = false;
      let panopticonPlaylistCache = null;
      const HomeLoadTrigger = {
        props: { loading: Boolean, error: String, progress: [Number, String] },
        emits: ['load'],
        template: `<div class="home-load-trigger" :aria-busy="String(loading)">
          <div v-if="loading" class="home-load-status" role="status"><span class="home-load-spinner" aria-hidden="true"></span>Loading more videos…</div>
          <div v-else-if="error" class="home-load-status is-error" role="status"><span>More videos could not be loaded.</span><button type="button" @click="$emit('load')">Retry</button></div>
          <button v-else class="home-load-fallback" type="button" @click="$emit('load')">Show next 3 rows <span aria-hidden="true">⌄</span></button>
        </div>`,
      };
      const AppNotice = {
        props: { message: String, heading: String, persistent: Boolean, rateLimit: Object, tone: { type: String, default: 'info' } },
        emits: ['dismiss'],
        template: `<div class="app-message" :class="'is-' + tone" :role="tone === 'error' ? 'alert' : 'status'">
          <span class="app-message-icon" aria-hidden="true">{{ tone === 'error' ? '!' : tone === 'success' ? '✓' : 'i' }}</span>
          <span class="app-message-copy"><strong v-if="heading">{{ heading }}</strong><span class="app-message-text">{{ message }}</span><span v-if="rateLimit?.until" ref="rateClock" class="rate-limit-clock"></span></span>
        </div>`,
        computed: { rateLimitKey() { return `${this.rateLimit?.startedAt || ''}|${this.rateLimit?.until || ''}`; } },
        mounted() { this.announce(); this.startDismissal(); this.updateRateClock(); },
        watch: { message() { this.announce(); this.startDismissal(); }, persistent() { this.startDismissal(); }, rateLimitKey() { this.updateRateClock(); } },
        beforeUnmount() { clearTimeout(this.dismissal); window.yourtubeRateLimitClock?.stop(this.$refs.rateClock); },
        methods: {
          updateRateClock() {
            this.$nextTick(() => window.yourtubeRateLimitClock?.update(this.$refs.rateClock, this.rateLimit));
          },
          announce() {
            if (this.message) window.dispatchEvent(new CustomEvent('yourtube-notification', {
              detail: { title: this.message, tone: this.tone }
            }));
          },
          startDismissal() {
            clearTimeout(this.dismissal);
            const duration = this.persistent ? 0 : this.tone === 'error' ? 10000 : 6000;
            window.yourtubeNoticeCountdown?.start(this.$el, duration);
            if (duration) this.dismissal = setTimeout(() => this.$emit('dismiss'), duration);
          }
        }
      };
      const HistoryCommentCarousel = {
        props: { comments: { type: Array, default: () => [] } },
        data: () => ({ page: 0 }),
        computed: {
          pageCount() { return Math.ceil(this.comments.length / 3); },
          visibleComments() { return this.comments.slice(this.page * 3, this.page * 3 + 3); },
          rangeLabel() {
            return this.comments.length ? `${this.page * 3 + 1}–${Math.min(this.page * 3 + 3, this.comments.length)} / ${this.comments.length}` : '';
          }
        },
        watch: { comments() { this.page = 0; } },
        methods: {
          step(direction) {
            if (this.pageCount) this.page = (this.page + direction + this.pageCount) % this.pageCount;
          },
          videoHref(comment) {
            if (!comment?.videoId) return '';
            const id = encodeURIComponent(comment.videoId);
            return comment.kind === 'short' ? '/shorts/' + id + '?yourtubeShortsSelection=direct' : '/watch/' + id;
          }
        },
        template: `<section class="history-comment-carousel" aria-label="Library comment samples">
          <div class="history-comment-samples-head">
            <div><h4>A few voices from your library</h4><span>Saved comment snapshots</span></div>
            <div v-if="pageCount > 1" class="history-carousel-controls">
              <button type="button" aria-label="Previous comments" @click="step(-1)">‹</button>
              <span>{{ rangeLabel }}</span>
              <button type="button" aria-label="Next comments" @click="step(1)">›</button>
            </div>
          </div>
          <div class="history-comment-carousel-grid" aria-live="polite">
            <template v-for="(comment, index) in visibleComments" :key="comment.videoId + ':' + page + ':' + index">
              <a v-if="videoHref(comment)" class="history-comment-card" :href="videoHref(comment)" :title="'Open video: ' + (comment.videoTitle || comment.videoId)">
                <blockquote><p>“{{ comment.text }}{{ comment.text.length >= 170 ? '…' : '' }}”</p><cite>{{ comment.author }}</cite></blockquote>
                <span v-if="comment.videoTitle" class="history-comment-card-source">{{ comment.videoTitle }} ↗</span>
              </a>
              <blockquote v-else><p>“{{ comment.text }}”</p><cite>{{ comment.author }}</cite></blockquote>
            </template>
          </div>
        </section>`
      };
      const HistoryInsights = {
        props: { overview: { type: Object, required: true } },
        data: () => ({ tab: 'watching', chart: 'playbackMs', selectedWeek: '' }),
        computed: {
          tabs() { return [{ key: 'watching', label: 'Watching' }, { key: 'sources', label: 'Sources' },
            { key: 'library', label: 'Library' }, { key: 'conversations', label: 'Conversations' }]; },
          chartOptions() { return [{ key: 'playbackMs', label: 'Playback' }, { key: 'acquisitions', label: 'Downloads' }, { key: 'stubs', label: 'Stubs' }]; },
          insights() { return this.overview.insights; },
          chartMax() { return Math.max(1, ...this.insights.weeks.map(week => Number(week[this.chart]) || 0)); },
          currentWeek() { return this.insights.weeks.find(week => week.week === this.selectedWeek) || this.insights.weeks.at(-1); },
          coveragePercent() {
            const c = this.insights.coverage;
            return c.viewedVideos ? Math.round(c.timedVideos * 100 / c.viewedVideos) : 0;
          }
        },
        methods: {
          count(n) { return new Intl.NumberFormat().format(Number(n) || 0); },
          time(ms) {
            if (Number(ms) > 0 && Number(ms) < 60000) return Math.floor(Number(ms) / 1000) + 's';
            const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
            return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : minutes + 'm';
          },
          bytes(n) {
            const value = Math.max(0, Number(n) || 0);
            if (!value) return '0 B';
            const unit = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
            return (value / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
          },
          weekLabel(value) {
            return new Date(value + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
          },
          chartValue(week) { return this.chart === 'playbackMs' ? this.time(week.playbackMs) : this.count(week[this.chart]); },
          sourceName(key) { return ({ x: 'X', yahoo: 'Yahoo Finance', torrent: 'Torrent', 'youtube-or-local': 'YouTube / local', unknown: 'Unknown' })[key] || key; },
          moveTab(event) {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = this.tabs.findIndex(tab => tab.key === this.tab);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? this.tabs.length - 1
              : (index + (event.key === 'ArrowRight' ? 1 : -1) + this.tabs.length) % this.tabs.length;
            this.tab = this.tabs[next].key;
            this.$nextTick(() => this.$el.querySelector('[data-history-tab="' + this.tab + '"]')?.focus());
          }
        },
        template: `<section class="history-insights">
          <div class="history-insights-tabs" role="tablist" aria-label="Library insights" @keydown="moveTab">
            <button v-for="item in tabs" :key="item.key" type="button" role="tab" :data-history-tab="item.key"
              :id="'history-tab-' + item.key" :aria-controls="'history-panel-' + item.key" :aria-selected="tab === item.key"
              :tabindex="tab === item.key ? 0 : -1" @click="tab = item.key">{{ item.label }}</button>
          </div>
          <div :id="'history-panel-' + tab" role="tabpanel" :aria-labelledby="'history-tab-' + tab" class="history-insights-panel" :key="tab">
            <template v-if="tab === 'watching'">
              <article class="history-detail-card history-chart-card">
                <div class="history-chart-heading"><div><span class="history-detail-kicker">LAST 12 WEEKS · UTC</span><h4>Library activity</h4></div>
                  <div class="history-chart-switch" aria-label="Chart metric">
                    <button v-for="option in chartOptions" :key="option.key" type="button" :aria-pressed="chart === option.key" @click="chart = option.key">{{ option.label }}</button>
                  </div>
                </div>
                <div class="history-chart-bars" aria-label="Weekly activity">
                  <button v-for="week in insights.weeks" :key="week.week" type="button" class="history-chart-column"
                    :class="{ 'is-selected': currentWeek.week === week.week }" :aria-pressed="currentWeek.week === week.week"
                    :aria-label="weekLabel(week.week) + ': ' + chartValue(week)" @click="selectedWeek = week.week">
                    <span :style="{ height: (100 * week[chart] / chartMax) + '%' }"></span>
                  </button>
                </div>
                <div class="history-chart-caption"><span>Week of {{ weekLabel(currentWeek.week) }}</span><strong>{{ chartValue(currentWeek) }}</strong></div>
              </article>
              <div class="history-overview-grid">
                <article class="history-detail-card"><span class="history-detail-kicker">WATCHING</span><h4>Playback patterns</h4>
                  <div class="history-detail-pair"><span>Videos</span><strong>{{ time(overview.playback.videoMs) }}</strong></div>
                  <div class="history-detail-pair"><span>Shorts</span><strong>{{ time(overview.playback.shortsMs) }}</strong></div>
                  <div class="history-detail-pair"><span>Days with timed playback</span><strong>{{ count(insights.sessions.activeDays) }}</strong></div>
                  <div class="history-detail-pair"><span>Longest recorded session</span><strong>{{ time(insights.sessions.longestMs) }}</strong></div>
                  <small>Daily average {{ time(overview.playback.dailyAverageMs) }} since tracking began.</small>
                </article>
                <article class="history-detail-card"><span class="history-detail-kicker">COVERAGE</span><h4>Playback record</h4>
                  <div class="history-detail-average"><span>Viewed videos with timing</span><strong>{{ coveragePercent }}%</strong></div>
                  <div class="history-source-track"><span :style="{ width: coveragePercent + '%' }"></span></div>
                  <div class="history-detail-pair"><span>Timed videos</span><strong>{{ count(insights.coverage.timedVideos) }}</strong></div>
                  <div class="history-detail-pair"><span>Without timing</span><strong>{{ count(insights.coverage.untimedVideos) }}</strong></div>
                  <small>Earlier views may lack duration. Missing time is excluded from playback totals.</small>
                </article>
              </div>
              <article v-if="insights.channels.length" class="history-detail-card">
                <span class="history-detail-kicker">TIME SPENT</span><h4>Most watched channels</h4>
                <div v-for="channel in insights.channels" :key="channel.channel" class="history-detail-pair">
                  <span>{{ channel.channel }} · {{ count(channel.videos) }} videos</span><strong>{{ time(channel.playbackMs) }}</strong>
                </div>
              </article>
            </template>
            <template v-else-if="tab === 'sources'">
              <article class="history-detail-card"><span class="history-detail-kicker">RECORDED PLAYBACK</span><h4>Time by source</h4>
                <div v-for="source in insights.sources" :key="source.provider" class="history-source-row">
                  <div><span>{{ sourceName(source.provider) }}</span><strong>{{ time(source.playbackMs) }}</strong></div>
                  <div class="history-source-track"><span :style="{ width: (100 * source.playbackMs / Math.max(1, overview.playback.videoMs + overview.playback.shortsMs)) + '%' }"></span></div>
                  <small>{{ count(source.videos) }} videos · {{ count(source.sessions) }} sessions</small>
                </div>
                <p v-if="!insights.sources.length" class="history-detail-empty">No timed playback yet.</p>
              </article>
              <article class="history-detail-card"><span class="history-detail-kicker">AVAILABLE MEDIA</span><h4>Library source mix</h4>
                <div v-for="source in overview.sources.mix" :key="source.provider" class="history-source-row">
                  <div><span>{{ source.label }} · {{ count(source.count) }} items</span><strong>{{ source.percent }}%</strong></div>
                  <div class="history-source-track"><span :style="{ width: source.percent + '%' }"></span></div>
                </div>
                <small>Based on currently accessible files.</small>
              </article>
            </template>
            <template v-else-if="tab === 'library'">
              <div class="history-overview-grid">
                <article class="history-detail-card"><span class="history-detail-kicker">LIBRARY HEALTH</span><h4>Media availability</h4>
                  <div class="history-detail-pair"><span>Saved stubs</span><strong>{{ count(insights.health.savedStubs) }}</strong></div>
                  <div class="history-detail-pair"><span>Accessible videos</span><strong>{{ count(insights.health.available) }}</strong></div>
                  <div class="history-detail-pair"><span>Accessible and verified</span><strong>{{ count(insights.health.verified) }}</strong></div>
                  <div class="history-detail-pair"><span>Container checked</span><strong>{{ count(insights.health.containerChecked) }}</strong></div>
                  <div class="history-detail-pair"><span>Ready records currently unavailable</span><strong>{{ count(insights.health.readyButUnavailable) }}</strong></div>
                  <small>Unavailable records may be on disconnected drives.</small>
                </article>
                <article class="history-detail-card"><span class="history-detail-kicker">ACQUISITION</span><h4>Transfer history</h4>
                  <div class="history-detail-pair"><span>Downloaded</span><strong>{{ bytes(overview.acquisition.totalBytes) }}</strong></div>
                  <div class="history-detail-pair"><span>Repeat downloads</span><strong>{{ count(overview.acquisition.repeatDownloads) }}</strong></div>
                  <div class="history-detail-pair"><span>Repeat transfer size</span><strong>{{ bytes(overview.acquisition.redownloadBytes) }}</strong></div>
                  <small>Only recorded acquisition events are included.</small>
                </article>
              </div>
              <article v-if="insights.storageLocations.length" class="history-detail-card">
                <span class="history-detail-kicker">ACCESSIBLE STORAGE</span><h4>Where media lives</h4>
                <div v-for="location in insights.storageLocations" :key="location.path" class="history-detail-pair">
                  <span :title="location.path">{{ location.local ? 'This computer' : location.path }}</span>
                  <strong>{{ count(location.count) }} · {{ bytes(location.bytes) }}</strong>
                </div>
                <small>Mounted locations only. Each video is counted once.</small>
              </article>
            </template>
            <template v-else>
              <article class="history-detail-card"><span class="history-detail-kicker">SAVED CONVERSATIONS</span><h4>Comments &amp; people</h4>
                <div class="history-detail-pair"><span>Saved comments and replies</span><strong>{{ count(overview.comments.count) }}</strong></div>
                <div class="history-detail-pair"><span>Commenter avatars saved</span><strong>{{ count(overview.comments.commenterAvatars) }}</strong></div>
                <div v-if="overview.comments.threads !== undefined" class="history-detail-pair"><span>Saved threads</span><strong>{{ count(overview.comments.threads) }}</strong></div>
                <div v-if="overview.comments.distinctAuthorLabels !== undefined" class="history-detail-pair"><span>Distinct author labels</span><strong>{{ count(overview.comments.distinctAuthorLabels) }}</strong></div>
                <div v-if="overview.comments.largestThread !== undefined" class="history-detail-pair"><span>Largest saved thread</span><strong>{{ count(overview.comments.largestThread) }}</strong></div>
                <div class="history-detail-pair"><span>Media you liked</span><strong>{{ count(overview.liked) }}</strong></div>
                <small>{{ count(overview.comments.words) }} words · estimated at 238 words per minute. Saved snapshots may be incomplete.</small>
              </article>
              <article v-if="overview.comments.sources?.length" class="history-detail-card">
                <span class="history-detail-kicker">SAVED REPLIES</span><h4>Comments by source</h4>
                <div v-for="source in overview.comments.sources" :key="source.provider" class="history-detail-pair">
                  <span>{{ sourceName(source.provider) }}</span><strong>{{ count(source.count) }}</strong>
                </div>
              </article>
              <slot name="comments"></slot>
            </template>
          </div>
        </section>`
      };
      createApp({
        components: { HomeLoadTrigger, AppNotice, HistoryCommentCarousel, HistoryInsights, VideoCard: { props: { video: Object, source: String, showStubActions: { type: Boolean, default: false }, showThumbnailActions: { type: Boolean, default: false }, offlineStub: { type: Boolean, default: false }, canDelete: { type: Boolean, default: false }, showExpiry: { type: Boolean, default: false }, showFileSize: { type: Boolean, default: false }, autoDeleteEnabled: { type: Boolean, default: false }, shortsMode: { type: Boolean, default: false } }, emits: ['delete', 'postpone'], template: cardTemplate, data: () => ({ now: Date.now(), expiryTimer: null, postponing: false, menuOpen: false, avatarFailed: false }), computed: { isShort() { return this.shortsMode || this.video?.kind === 'short'; }, videoHref() { return this.isShort ? `/shorts/${encodeURIComponent(this.video.id)}?yourtubeShortsSelection=direct` : `/watch/${encodeURIComponent(this.video.id)}`; }, sourceLabel() { if (/downloaded|liked/i.test(this.source || '')) return ''; if (this.video.sourceLabel) return this.video.sourceLabel; return `From ${this.source || 'homepage'}`; }, expirySeconds() { return this.video.expiresAt ? Math.ceil((Date.parse(this.video.expiresAt) - this.now) / 1000) : 0; }, pulledAgo() { const timestamp = Date.parse(this.video.sourceSeenAt || this.video.seenAt || this.video.acquiredAt || ''); if (!Number.isFinite(timestamp)) return ''; const elapsed = Math.max(0, this.now - timestamp); if (elapsed > (23 * 60 + 59) * 60_000) return `${Math.max(1, Math.round(elapsed / 86_400_000))}D ago`; const minutes = Math.max(1, Math.floor(elapsed / 60_000)); if (minutes < 60) return `${minutes}m ago`; const hours = Math.floor(minutes / 60); const remainder = minutes % 60; return remainder ? `${hours}h${remainder}m ago` : `${hours}h ago`; }, publishedLabel() { const raw = String(this.video.publishedAt || ''); const precision = this.video.publishedAtPrecision || (/T/.test(raw) ? 'exact' : 'date'); const exactTime = precision === 'exact' ? Date.parse(raw) : NaN; const platform = this.video.sourceProvider === 'yahoo' ? 'Yahoo Finance' : this.video.sourceProvider === 'x' ? 'X' : 'YouTube'; if (Number.isFinite(exactTime) && exactTime <= this.now) { const elapsed = this.now - exactTime; if (elapsed < 86_400_000) { const minutes = Math.max(1, Math.floor(elapsed / 60_000)); return `First published on ${platform} ${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')} ago`; } return `First published on ${platform} ${new Date(exactTime).toLocaleString()}`; } const age = this.video.publishedAge || this.video.meta?.match(/\b(?:\d+\s+)?(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b/i)?.[0] || ''; if (age) return `First published on ${platform} ${age}`; if (precision === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return `First published on ${platform} ${new Date(`${raw}T00:00:00`).toLocaleDateString()}`; return ''; }, sourceUnavailableLabel() { const a = this.video.sourceAvailability || {}; const observed = Date.parse(a.firstUnavailableAt || a.lastCheckedAt || ''); const publicLabel = a.status === 'private' ? 'Public check: private' : a.status === 'removed' ? 'YouTube reports removed' : a.status === 'unavailable' ? 'Public check: uncertain' : ''; const browserLabel = a.browserStatus === 'accessible' ? 'Signed-in browser: accessible' : a.browserStatus === 'blocked' ? 'Signed-in browser: unavailable' : ''; if (!publicLabel && !browserLabel) return ''; const time = publicLabel && Number.isFinite(observed) ? ` · first observed ${new Date(observed).toLocaleString()}` : ''; return [publicLabel, browserLabel].filter(Boolean).join(' · ') + time; }, sourceAvailabilityTitle() { const a = this.video.sourceAvailability || {}; const lastAvailable = Date.parse(a.lastAvailableAt || ''); const firstUnavailable = Date.parse(a.firstUnavailableAt || a.lastCheckedAt || ''); const nextCheck = Date.parse(a.nextCheckAt || ''); const browserChecked = Date.parse(a.browserCheckedAt || ''); return `Public server check · ${a.confidence || 'not checked'} confidence. Last confirmed publicly available: ${Number.isFinite(lastAvailable) ? new Date(lastAvailable).toLocaleString() : 'not confirmed'}. First observed public restriction: ${Number.isFinite(firstUnavailable) ? new Date(firstUnavailable).toLocaleString() : 'unknown'}. ${nextCheck > Date.now() ? `Next public check: ${new Date(nextCheck).toLocaleString()}. ` : ''}${a.browserStatus ? `Signed-in browser status: ${a.browserStatus}${Number.isFinite(browserChecked) ? ` at ${new Date(browserChecked).toLocaleString()}` : ''}. ` : ''}${a.reason || a.browserReason || ''}`; } }, mounted() { if (this.showExpiry || (this.sourceLabel && (this.video.sourceSeenAt || this.video.seenAt)) || this.video.publishedAt || this.video.publishedAge) this.expiryTimer = setInterval(() => { this.now = Date.now(); }, this.showExpiry ? 1000 : 30_000); document.addEventListener('click', this.closeMenuOnOutsideClick); }, beforeUnmount() { clearInterval(this.expiryTimer); document.removeEventListener('click', this.closeMenuOnOutsideClick); }, methods: { toggleMenu() { this.menuOpen = !this.menuOpen; }, handleVideoLink(event) { if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); event.stopPropagation(); if (this.offlineStub) this.$root.switchOnlineAndPlay(this.video, { shorts: this.isShort }); else this.$root.openVideoCard(this.video, event); }, closeMenuOnOutsideClick(event) { if (this.menuOpen && !this.$el.contains(event.target)) this.menuOpen = false; }, runAction(action) { this.menuOpen = false; this.$root.performVideoAction(action, this.video); }, channelHref(video) { if (!video?.channelKey) return ''; const key = String(video.channelKey); const path = key.startsWith('@') ? `@${encodeURIComponent(key.slice(1))}` : key.split('/').map(encodeURIComponent).join('/'); return `/channel/${path}/videos`; }, avatarInitials(channel) { return String(channel || '?').trim().split(/\s+/).map(word => word[0]).join('').slice(0, 2).toUpperCase() || '?'; }, thumbnailSrc(video) { return video.thumbnail || '/image-placeholder.svg'; }, thumbnailError(event) { const image = event.currentTarget; if (image.dataset.placeholderTried) image.remove(); else { image.dataset.placeholderTried = 'true'; image.src = '/image-placeholder.svg'; } }, viewedLabel(count) { const value = Number(count) || 0; return `Viewed ${value} ${value === 1 ? 'time' : 'times'}`; }, formatExpiry(seconds) { const value = Math.max(0, Number(seconds) || 0); const hours = Math.floor(value / 3600); const minutes = Math.floor(value % 3600 / 60); const secs = value % 60; return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`; }, postpone(video) { if (this.postponing) return; this.postponing = true; this.$emit('postpone', video); setTimeout(() => { this.postponing = false; }, 3000); } } } },
        data: () => ({ feedbackSuppressions: {}, historyOverviewExpanded: false, historyOverviewLoading: false, historyOverviewRefreshing: false, historyOverviewCachedAt: '', historyOverviewRequest: 0, historyOverviewError: '', historyOverview: null, historySummary: null, historySummaryLoading: false, historySummaryError: '', videos: [], homeInitialLoaded: false, homeVideosOffset: 0, homeVideosHasMore: false, homeVideosLoadingMore: false, homeVideosLoadError: "", homeVideosLoadToken: 0, xHomepageTopic: '', xHomepageTopicFeed: { videos: [], offset: 0, hasMore: false, loading: false, error: '', token: 0, loadedAt: '' }, externalHomeFeeds: { x: { videos: [], offset: 0, hasMore: false, loading: false, error: "", token: 0 }, yahoo: { videos: [], offset: 0, hasMore: false, loading: false, error: "", token: 0 } }, likedVideos: [], likedLoading: false, likedError: '', likedLoadToken: 0, likedLoadedAt: 0, shortsVideos: [], shortsPlatforms: window.yourtubeShortsSources?.get() || {}, shortsSource: 'live', shortsLiveSessionStartedAt: 0, liveShortsSessionIds: [], liveShortsPlaylistIds: [], liveShortsPlaylistActive: false, shortsLoading: false, shortsLoadToken: 0, homepageCategories: [], magicPlaylistCards: [], magicPlaylistSignature: '', magicPlaylistRefreshAttemptedAt: 0, homepageCategoryVideos: [], homepageCategoryLoading: false, homepageCategoryError: '', homepageCategoryOffset: 0, homepageCategoryHasMore: false, homepageCategoryTotal: 0, homepageCategoryLoadedAt: '', homepageCategoryRequestToken: 0, homepageLayout: { captureId: '', capturedAt: '', sections: [] }, downloadedVideos: [], downloadedVisibleRows: 3, downloadedAutoLoadAt: 0, downloadedLoading: false, historyVideos: [], historyPage: { nextCursor: '', hasMore: false, loading: false, error: '', loadedAt: 0 }, playlists: [], dailyMix: { items: [], localCount: 0 }, dailyMixLoading: false, dailyMixError: '', dailyMixLoadPromise: null, selectedPlaylist: null, selectedPlaylistId: '', playlistLoading: false, deletingPlaylistId: '', playlistSaving: false, playlistPlayLoading: false, playlistRedownloadLoading: false, playlistRedownloadResult: null, playlistRedownloadPlaylistId: '', playlistDuplicating: false, playlistOperationError: '', playlistOperationPlaylistId: '', playlistStatus: '', playlistCaptureStatus: '', playlistCaptureError: '', playlistCaptureRequestId: '', playlistCaptureRequestedId: '', playlistCaptureTimeout: null, playlistPollTimer: null, playlistLoadToken: 0, playlistPollInFlight: false, showPlaylistCreate: false, playlistCreateKind: 'manual', smartPlaylistRules: { source: 'all', phrase: '', localOnly: false, unwatchedOnly: false, likedOnly: false, sort: 'newest', limit: 50 }, newPlaylistTitle: '', playlistVideoToAdd: null, playlistDialogSelectedId: '', playlistDialogNewTitle: '', downloadSortOrder: 'newest', downloadedKindFilter: 'all', downloadedSourceFilter: 'all', autoDeleteEnabled: false, autoDeleteUpdating: false, autoDeleteUpdatedAt: '', searchVideos: [], searchResultCache: null, localSearchPreview: [], localSearchTotal: 0, subscriptions: [], networkMode: 'online', backgroundTrafficPaused: Boolean(window.yourtubeBackgroundTraffic?.paused), serverReachable: true, serverFailureCount: 0, homeInitialLoaded: false, networkModeUpdating: false, modeTransitionTarget: '', networkNotice: '', youtubeRateLimit: null, offlinePreparation: { phase: 'comments', completed: 0, total: 0 }, skipCommentAvatars: false, skipCommentAvatarUpdating: false, modePollTimer: null, backgroundQueueExpanded: false, backgroundQueueLoading: false, backgroundQueueError: '', backgroundRetrying: {}, backgroundQueueTimer: null, backgroundQueue: { updatedAt: '', totalItems: 0, groups: [] }, stats: { localFiles: 0, localVideos: 0, localShorts: 0, mediaBytes: 0, mediaIntegrity: { verified: 0, containerChecked: 0, unchecked: 0, failed: 0 }, historicalViews: 0, extensionVideos: 0, activeDownloads: 0, pausedDownloads: 0, queuedDownloads: 0, activeChannelCaptures: 0, durationLookupActive: false, pendingDurations: 0, downloadMetadata: { ready: 0, total: 0, pending: 0, active: false, phase: '', message: '' } }, error: '', actionNotice: '', actionError: false, noticeTimers: {}, mediaStorageNoticeCompact: false, dismissedNetworkNotice: '', refreshing: false, refreshTimer: null, searchPollTimer: null, searchLivePollTimer: null, searchDebounceTimer: null, searchCollectionTimer: null, searchHistoryTimer: null, searchRequestToken: 0, searchTerm: '', searchSessionId: '', searchSelectionRecorded: false, searchHistoryRecordedId: '', searchHistory: [], searchHistoryLoading: false, searchFocused: false, searchDropdownVisible: false, searchOutsideHandler: null, searchOffset: 0, searchVisibleRows: 3, searchTotal: 0, searchHasMore: false, searchResultsReady: false, searchStableCount: 0, searchLastSignature: '', searchLoading: false, searchError: '', searchSessionComplete: false, searchSessionAcknowledged: false, searchSource: 'youtube', activeSearchSource: 'youtube', currentView: 'home', channelKey: '', channelTab: 'videos', channelData: null, channelVideos: [], channelCaptures: [], channelCaptureId: '', channelCaptureStatus: '', channelCaptureError: '', channelLoading: false, channelPollTimer: null, channelOpenTimeout: null, channelLoadToken: 0, channelTabs: [{ key: 'home', label: 'Home' }, { key: 'videos', label: 'Videos' }, { key: 'shorts', label: 'Shorts' }, { key: 'streams', label: 'Live' }, { key: 'playlists', label: 'Playlists' }, { key: 'community', label: 'Community' }], query: '', activeChip: 'all', forYouAgeFilter: '', homeExpanded: {}, homeViewportWidth: window.innerWidth || 1280, subscriptionsExpanded: false, clipsVisible: false, collapsedSections: {}, topics: ['Music', 'Gaming', 'News', 'Live', 'Sports', 'Learning', 'Movies & TV', 'Podcasts'], youLinks: ['Your channel', 'History', 'Playlists', 'Daily Mix', 'Watch later', 'Liked videos', 'Your videos'], exploreLinks: ['Music', 'Movies & TV', 'Live'] }),
        computed: {
          homepageChips() {
            const fallback = [
              { key: 'music', title: 'Music' }, { key: 'live', title: 'Live' },
              { key: 'gaming', title: 'Gaming' }, { key: 'mixes', title: 'Mixes' },
              { key: 'news', title: 'News' }, { key: 'podcasts', title: 'Podcasts' },
              { key: 'recently-uploaded', title: 'Recently uploaded' }, { key: 'watched', title: 'Watched' }
            ];
            const categories = this.homepageCategories.length ? [...this.homepageCategories] : [...fallback];
            if (!categories.some(category => category.key === 'live')) categories.splice(Math.min(1, categories.length), 0, { key: 'live', title: 'Live' });
            return [{ key: 'all', title: 'All' }, ...categories];
          },
          activeHomepageCategory() { return this.homepageCategories.find(category => category.key === this.activeChip) || null; },
          xHomepageTopics() { return this.homepageCategories.filter(category => category.provider === 'x'); },
          xHomepageTopicsAwaitingRefresh() {
            return this.xHomepageTopics.some(topic => {
              const seen = Date.parse(topic.lastSeen || '');
              return Number.isFinite(seen) && Date.now() - seen >= 2 * 60 * 60_000;
            });
          },
          visibleHomepageCategoryVideos() { return this.homepageCategoryVideos.filter(video => this.isRecommendationVisible(video)); },
          playlistCaptureHeading() {
            if (this.playlistCaptureStatus === 'opening') return 'Opening a background YouTube tab';
            if (this.playlistCaptureStatus === 'capturing') return 'Collecting playlist videos';
            if (this.playlistCaptureStatus === 'syncing') return 'Playlist scanned; syncing saved entries';
            if (this.playlistCaptureStatus === 'complete') return 'Playlist capture complete';
            if (this.playlistCaptureStatus === 'finished') return 'The playlist is still incomplete';
            if (this.playlistCaptureStatus === 'offline' || this.networkMode !== 'online') return 'Playlist acquisition is paused while offline';
            if (this.playlistCaptureStatus === 'error') return 'Could not start playlist acquisition';
            return 'Preparing playlist acquisition';
          },
          playlistCaptureDetail() {
            if (this.playlistCaptureError) return this.playlistCaptureError;
            if (this.playlistCaptureStatus === 'syncing') return 'The YouTube tab finished scanning. YourTube is waiting for the local playlist record to catch up.';
            if (this.playlistCaptureStatus === 'finished') return 'YourTube saved the items it could load. You can retry to collect more; this view keeps checking for updates.';
            return 'YourTube is collecting items from your signed-in YouTube page in the background. This list updates automatically.';
          },
          offlineTransitionActive() { return this.modeTransitionTarget === 'offline' || this.networkMode === 'preparing'; },
          backgroundPreparationActive() { return this.networkMode === 'online' && ['queued', 'running'].includes(this.offlinePreparation.status); },
          modeTransitionActive() { return this.modeTransitionTarget === 'online' || this.offlineTransitionActive; },
          backgroundWorkActive() { return this.modeTransitionActive || this.backgroundPreparationActive || this.stats.activeDownloads > 0 || this.stats.queuedDownloads > 0 || (this.networkMode === 'online' && this.stats.activeChannelCaptures > 0) || this.stats.durationLookupActive || (this.networkMode === 'online' && this.stats.pendingDurations > 0) || (this.networkMode === 'online' && this.stats.downloadMetadata?.pending > 0); },
          backgroundStatus() {
            if (this.modeTransitionTarget === 'online') return 'Checking internet connection before switching Online…';
            if (this.offlineTransitionActive) {
              const message = this.offlinePreparation.message || 'Waiting for media downloads to settle before Offline mode…';
              const { completed, total } = this.offlinePreparation;
              return total > 0 && !/\b\d+\s*\/\s*\d+\b/.test(message) ? `${message} · ${completed}/${total}` : message;
            }
            if (this.offlinePreparation.status === 'paused') return 'Preparation paused · resumes in the background next time you switch Online';
            if (this.backgroundPreparationActive) {
              const message = this.offlinePreparation.message || `Preparing ${this.offlinePreparation.phase || 'your local library'} in the background`;
              const { completed, total, current } = this.offlinePreparation;
              const count = Math.max(Number(completed) || 0, Number(current) || 0);
              return total > 0 && !/\b\d+\s*\/\s*\d+\b/.test(message) ? `${message} · ${count}/${total}` : message;
            }
            if (this.networkMode === 'offline') {
              if (this.offlinePreparation.status === 'paused') return 'Preparation paused · resumes in the background next time you switch Online';
              if (this.stats.activeChannelCaptures > 0) return `${this.stats.activeChannelCaptures} channel ${this.stats.activeChannelCaptures === 1 ? 'section is' : 'sections are'} paused until Online`;
              if (this.stats.queuedDownloads > 0) return `${this.stats.queuedDownloads} download ${this.stats.queuedDownloads === 1 ? 'retry is' : 'retries are'} paused until Online`;
              if (this.stats.downloadMetadata?.pending > 0) return `${this.stats.downloadMetadata.pending} downloaded video metadata ${this.stats.downloadMetadata.pending === 1 ? 'item is' : 'items are'} waiting for Online`;
              return this.autoDeleteEnabled ? 'Offline · local library ready · 24-hour cleanup active' : 'Offline · local library ready';
            }
            if (this.stats.activeDownloads > 0) return `${this.stats.activeDownloads} media ${this.stats.activeDownloads === 1 ? 'download is' : 'downloads are'} active`;
            if (this.stats.activeChannelCaptures > 0) return `Collecting ${this.stats.activeChannelCaptures} channel ${this.stats.activeChannelCaptures === 1 ? 'section' : 'sections'}`;
            if (this.stats.durationLookupActive) return 'Preparing video lengths · one lookup in progress';
            if (this.stats.downloadMetadata?.active) return this.stats.downloadMetadata.message || `Preparing local media metadata · ${this.stats.downloadMetadata.ready}/${this.stats.downloadMetadata.total}`;
            if (this.stats.downloadMetadata?.pending > 0) return `Preparing local media metadata · ${this.stats.downloadMetadata.ready}/${this.stats.downloadMetadata.total}`;
            if (this.stats.queuedDownloads > 0) return `${this.stats.queuedDownloads} media ${this.stats.queuedDownloads === 1 ? 'download is' : 'downloads are'} queued for retry`;
            if (this.stats.pendingDurations > 0) return `Preparing video lengths · ${this.stats.pendingDurations} waiting, one lookup every 5 minutes`;
            if (this.autoDeleteEnabled) return 'Monitoring local media · 24-hour cleanup active';
            return 'Background queue idle · local library ready';
          },
          statusPreparationBusy() { return ['queued', 'running'].includes(this.offlinePreparation.status) || this.modeTransitionTarget === 'offline'; },
          statusModeLabel() { return this.modeTransitionTarget === 'online' ? 'GOING ONLINE' : this.offlineTransitionActive ? 'GOING OFFLINE' : this.backgroundPreparationActive ? 'ONLINE · BACKGROUND PREP' : this.networkMode.toUpperCase(); },
          statusDiscoveryLabel() { return this.offlineTransitionActive || this.networkMode !== 'online' ? 'paused · local only' : 'online · capture enabled'; },
          statusPageHeadline() {
            if (this.modeTransitionTarget === 'online') return 'Checking the online connection';
            if (this.offlineTransitionActive) {
              if (this.offlinePreparation.phase === 'downloads') return 'Settling active media';
              if (this.offlinePreparation.phase === 'video lengths') return 'Preparing video lengths';
              if (this.offlinePreparation.phase) return `Preparing ${this.offlinePreparation.phase}`;
              return 'Preparing your local library';
            }
            if (this.offlinePreparation.status === 'paused') return 'Offline mode active · preparation paused';
            if (this.backgroundPreparationActive) return `Preparing ${this.offlinePreparation.phase || 'your library'} in the background`;
            if (this.networkMode === 'offline') return 'Your local library is ready';
            if (this.stats.activeDownloads > 0) return 'Media transfers are in progress';
            if (this.stats.activeChannelCaptures > 0) return 'Collecting channel sections';
            if (this.stats.durationLookupActive || this.stats.pendingDurations > 0) return 'Preparing video lengths';
            return 'Background systems are standing by';
          },
          statusPageSummary() {
            if (this.offlineTransitionActive) return 'The local library is being staged in order. New YouTube discovery is paused as soon as Going offline begins; transfers already underway are allowed to finish.';
            if (this.offlinePreparation.status === 'paused') return 'Offline mode is active. The remaining preparation is paused and will resume in the background the next time you switch YourTube Online.';
            if (this.backgroundPreparationActive) return 'YourTube remains Online while the paused library preparation continues in the background. New discovery and normal app use stay available.';
            if (this.networkMode === 'offline') return 'YourTube is serving the local library. New discovery and acquisition stay paused until Online mode returns.';
            return 'YourTube keeps local media, metadata, and capture queues coordinated here. Select a stage below to see what offline preparation will collect.';
          },
          offlineStageCards() {
            const stages = [
              { phase: 'downloads', title: 'Settle active media', description: 'Let media transfers already in progress finish, then hold queued download retries.' },
              { phase: 'video lengths', title: 'Video lengths', description: 'Fill missing lengths from playback or local files, then use paced metadata lookups where needed.' },
              { phase: 'comments', title: 'Comments', description: 'Fetch and store comments for videos with playable local media.' },
              { phase: 'thumbnails', title: 'Thumbnails', description: 'Cache thumbnails used by the local library and recommendations.' },
              { phase: 'avatars', title: 'Channel avatars', description: 'Cache channel and subscription images referenced by local pages.' },
              { phase: 'comment avatars', title: 'Comment avatars', description: 'Cache commenter images attached to stored comments.' }
            ];
            const active = ['queued', 'running'].includes(this.offlinePreparation.status);
            const paused = this.offlinePreparation.status === 'paused';
            const ready = this.offlinePreparation.status === 'complete' || (this.networkMode === 'offline' && !active && !paused);
            const currentIndex = stages.findIndex(stage => stage.phase === this.offlinePreparation.phase);
            return stages.map((stage, index) => {
              const skippedByPreference = stage.phase === 'comment avatars' && (
                (Array.isArray(this.offlinePreparation.skippedPhases) && this.offlinePreparation.skippedPhases.includes(stage.phase)) ||
                (this.skipCommentAvatars && (active || paused) && currentIndex >= 0 && index >= currentIndex)
              );
              const alreadyComplete = ready || ((active || paused) && currentIndex >= 0 && index < currentIndex);
              const state = skippedByPreference && alreadyComplete ? 'skipped' : alreadyComplete ? 'complete' : active && index === currentIndex ? 'active' : paused && index === currentIndex ? 'paused' : skippedByPreference ? 'skipped' : 'waiting';
              const count = Math.max(Number(this.offlinePreparation.completed) || 0, Number(this.offlinePreparation.current) || 0);
              const total = Number(this.offlinePreparation.total) || 0;
              return { ...stage, index: index + 1, state, stateLabel: state === 'complete' ? 'Complete' : state === 'active' ? (skippedByPreference ? 'Skipping' : 'In progress') : state === 'paused' ? 'Paused' : state === 'skipped' ? 'Skipped' : active ? 'Queued' : 'Standby', progressLabel: state === 'active' || state === 'paused' ? (total ? `${count}/${total} items in this stage` : 'No items in this stage') : '' };
            });
          },
          statusCurrentStageTitle() { return this.offlineStageCards.find(stage => stage.state === 'active' || stage.state === 'paused')?.title || (this.networkMode === 'offline' ? 'Local library' : 'Background queue'); },
          durationTelemetryDetail() {
            const passTotal = Number(this.offlinePreparation?.total) || 0;
            const passActive = ['queued', 'running', 'paused'].includes(this.offlinePreparation?.status) && this.offlinePreparation?.phase === 'video lengths';
            return passActive && passTotal
              ? `Missing across all tracked stubs · ${this.formatCount(passTotal)} in this Offline preparation pass`
              : 'Missing across all tracked stubs';
          },
          mediaFolderTelemetryDetail() {
            const folder = this.stats.mediaFolder;
            if (!folder?.available) return folder?.error || 'Waiting for the media folder';
            if (folder.externalVolumeUnavailable) return 'USB not mounted · using local storage';
            const storage = folder.storage || {};
            if (['detected', 'waiting', 'scanning', 'copying', 'finalizing'].includes(storage.state)) return storage.message || 'External drive is being prepared';
            if (storage.state === 'ready' && storage.activeDirectory) return `Library active · ${storage.activeDirectory}`;
            const checking = Number(folder.checkingCount) || 0;
            if (checking) return `${this.formatCount(checking)} ${checking === 1 ? 'file is' : 'files are'} being checked`;
            const unmatched = Array.isArray(folder.unmatchedFiles) ? folder.unmatchedFiles.length : 0;
            if (unmatched) return `${this.formatCount(unmatched)} files need an ID-based filename`;
            return folder.configuredSeparately ? 'Watching the configured media folder' : 'Watching data/media for file changes';
          },
          mediaStorageNoticeKey() {
            const storage = this.stats.mediaFolder?.storage || {};
            if (['detected', 'waiting', 'scanning', 'copying', 'finalizing', 'unavailable'].includes(storage.state)) {
              return `${storage.transitionId || `storage-${storage.state}`}\n${storage.state}`;
            }
            const event = storage.lastEvent;
            return event?.id && event?.status ? `${event.id}\n${event.status}` : '';
          },
          mediaStorageNotice() {
            const storage = this.stats.mediaFolder?.storage || {};
            const activeStates = ['detected', 'waiting', 'scanning', 'copying', 'finalizing', 'unavailable'];
            if (activeStates.includes(storage.state)) {
              const totalBytes = Math.max(0, Number(storage.totalBytes) || 0);
              const completedBytes = Math.max(0, Number(storage.completedBytes) || 0);
              const currentBytes = Math.max(0, Number(storage.currentFileBytes) || 0);
              const totalFiles = Math.max(0, Number(storage.totalFiles) || 0);
              const completedFiles = Math.max(0, Number(storage.completedFiles) || 0);
              const progress = totalBytes ? Math.min(100, Math.round((completedBytes + currentBytes) * 100 / totalBytes))
                : totalFiles ? Math.min(100, Math.round(completedFiles * 100 / totalFiles)) : 0;
              const titles = {
                unavailable: 'External drive unavailable',
                detected: storage.destination === 'local' ? 'Preparing to move your library to this computer' : 'External drive connected',
                waiting: 'Waiting for a safe time to move the library',
                scanning: 'Preparing your library move', copying: `Moving your library to ${storage.destination === 'local' ? 'this computer' : 'the external drive'}`,
                finalizing: 'Finishing the library switch'
              };
              const networkDetail = this.networkMode === 'offline'
                ? (this.networkNotice || 'YourTube is Offline. Background asset lookups and thumbnail preparation are paused.')
                : '';
              return {
                id: storage.transitionId || `storage-${storage.state}`, state: storage.state,
                title: titles[storage.state] || 'Moving your library', detail: storage.message || '',
                networkDetail,
                path: storage.targetDirectory || '', currentFile: storage.currentFile || '',
                waitingFor: Array.isArray(storage.waitingFor) ? storage.waitingFor : [],
                progress, determinate: totalBytes > 0 || totalFiles > 0,
                progressLabel: storage.state === 'unavailable' ? '' : totalFiles
                  ? `${this.formatCount(completedFiles)} of ${this.formatCount(totalFiles)} assets · ${this.formatBytes(Math.min(totalBytes, completedBytes + currentBytes))} of ${this.formatBytes(totalBytes)}`
                  : storage.state === 'scanning' && Number(storage.scannedFiles) > 0
                    ? `Scanning · ${this.formatCount(storage.scannedFiles)} assets found · ${this.formatBytes(storage.scannedBytes)}`
                    : storage.state === 'unavailable' ? '' : 'Scanning for media and supporting assets', dismissible: false
              };
            }

            const event = storage.lastEvent;
            if (!event?.id || event.id === this.stats.dismissedStorageNoticeId) return null;
            const titles = {
              completed: event.destination === 'local' ? 'Your library is ready on this computer' : 'Your library is ready on the external drive',
              error: 'The library move needs attention',
              unavailable: 'External drive unavailable',
              available: 'External drive connected'
            };
            const detail = event.status === 'completed'
              ? `${Number(event.moved) || 0} moved · ${Number(event.deduplicated) || 0} identical copies merged · ${Number(event.conflicts) || 0} different files kept at source${Number(event.keptLocal) ? ` · ${Number(event.keptLocal)} kept assets remain available locally` : ''}`
              : event.message || 'YourTube is keeping the local library available.';
            return {
              id: event.id, state: event.status, title: titles[event.status] || 'Media storage update',
              detail, path: ['error', 'unavailable'].includes(event.status)
                ? (event.targetDirectory || event.activeDirectory || '')
                : (event.activeDirectory || event.targetDirectory || ''),
              progress: event.status === 'completed' ? 100 : 0,
              determinate: event.status === 'completed',
              progressLabel: event.status === 'completed'
                ? `${this.formatCount(event.totalFiles)} assets · ${this.formatBytes(event.totalBytes)}` : '',
              dismissible: true
            };
          },
          statusProgressLabel() {
            if (this.offlinePreparation.status === 'complete' || this.networkMode === 'offline' && !['queued', 'running', 'paused'].includes(this.offlinePreparation.status)) return 'READY';
            const total = Number(this.offlinePreparation.total) || 0;
            const count = Math.min(total, Math.max(Number(this.offlinePreparation.completed) || 0, Number(this.offlinePreparation.current) || 0));
            if (this.offlinePreparation.status === 'paused') return `PAUSED · ${count}/${total}`;
            if (!['queued', 'running'].includes(this.offlinePreparation.status)) return '—';
            return `${count}/${total}`;
          },
          statusProgressPercent() {
            if (this.statusProgressLabel === 'READY') return 100;
            const total = Number(this.offlinePreparation.total) || 0;
            if (!total) return 0;
            const count = Math.min(total, Math.max(Number(this.offlinePreparation.completed) || 0, Number(this.offlinePreparation.current) || 0));
            return Math.round(count / total * 100);
          },
          statusCompletedStageCount() { return this.offlineStageCards.filter(stage => stage.state === 'complete').length; },
          statusSkippedStageCount() { return this.offlineStageCards.filter(stage => stage.state === 'skipped').length; },
          statusNextStage() {
            const activeIndex = this.offlineStageCards.findIndex(stage => stage.state === 'active');
            if (activeIndex >= 0) return this.offlineStageCards.slice(activeIndex + 1).find(stage => stage.state === 'waiting') || null;
            const pausedIndex = this.offlineStageCards.findIndex(stage => stage.state === 'paused');
            if (pausedIndex >= 0) return this.offlineStageCards.slice(pausedIndex + 1).find(stage => stage.state === 'waiting') || null;
            return this.offlineStageCards.find(stage => stage.state === 'waiting') || null;
          },
          statusCurrentMessage() { return this.offlineTransitionActive || this.offlinePreparation.status === 'paused' || this.backgroundPreparationActive ? this.offlinePreparation.message || this.backgroundStatus : this.backgroundStatus; },
          searchVisibleCount() { return this.searchVisibleRows * this.homepageRowSize('video'); },
          visibleSearchVideos() { return this.searchVideos.slice(0, this.searchVisibleCount); },
          selectedPlaylistItems() { const items = this.selectedPlaylist?.items || []; return this.selectedPlaylist?.kind === 'daily-mix' && this.networkMode !== 'online' ? items.filter(video => Number(video.downloaded) === 1 || this.downloadedVideos.some(localVideo => localVideo.id === video.id)) : items; },
          playlistWallpaperWords() {
            const playlist = this.selectedPlaylist;
            if (!playlist) return [];
            const items = this.selectedPlaylistItems;
            const words = [playlist.title, playlist.channel, playlist.source === 'youtube' ? 'YouTube' : '',
              `${items.length} videos`, ...items.slice(0, 6).flatMap(item =>
                [item.sourceDiscoveryLabel || item.channel, item.title])].map(value => String(value || '').trim()).filter(Boolean);
            if (!words.length) return [];
            const cacheKey = JSON.stringify([playlist.id || playlist.title, words]);
            if (panopticonPlaylistCache?.key === cacheKey) return panopticonPlaylistCache.words;
            let seed = 2166136261;
            for (const char of String(playlist.id || playlist.title || '')) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619) >>> 0;
            const random = () => {
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              return seed / 4294967296;
            };
            const inks = ['#292b2e', '#34363a', '#414349', '#303236'];
            const layout = Array.from({ length: 6 }, (_, index) => ({
              key: index,
              text: words[index % words.length],
              style: {
                left: `${34 + (index % 3) * 21 + random() * 3}%`,
                top: `${13 + Math.floor(index / 3) * 52 + random() * 5}%`,
                fontSize: `${14 + random() * 15}px`,
                color: inks[Math.floor(random() * inks.length)]
              }
            }));
            panopticonPlaylistCache = { key: cacheKey, words: layout };
            return layout;
          },
          selectedPlaylistSummary() {
            const playlist = this.selectedPlaylist;
            if (!playlist) return '';
            const total = playlist.items?.length || 0;
            if (playlist.kind === 'smart') {
              const rules = playlist.rules || {};
              const criteria = [];
              if (rules.source && rules.source !== 'all') criteria.push({ youtube: 'YouTube', yahoo: 'Yahoo Finance' }[rules.source] || rules.source);
              if (rules.phrase) criteria.push(`“${rules.phrase}”`);
              if (rules.localOnly) criteria.push('local copies');
              if (rules.unwatchedOnly) criteria.push('unwatched');
              if (rules.likedOnly) criteria.push('liked');
              if (!criteria.length) criteria.push('all videos');
              criteria.push({ newest: 'newest first', 'most-viewed': 'most viewed', 'recently-added': 'recently added' }[rules.sort] || 'newest first');
              return `${total} current matches · ${criteria.join(' · ')} · up to ${rules.limit || 50} · refreshes when opened`;
            }
            if (playlist.kind === 'torrent-collection') {
              const declared = Math.max(total, Number(playlist.declaredItemCount) || total);
              return total < declared ? `${total} of ${declared} episodes acquired` : `${total} ${total === 1 ? 'episode' : 'episodes'} · Local torrent collection`;
            }
            if (playlist.kind === 'daily-mix') {
              return this.networkMode === 'online'
                ? `${total} picks · Generated daily from your listening`
                : `${this.selectedPlaylistItems.length} of ${total} picks available locally`;
            }
            const count = playlist.source === 'youtube' && Number(playlist.declaredItemCount) > total
              ? `${total} of ${playlist.declaredItemCount} detected`
              : `${total} ${total === 1 ? 'video' : 'videos'}`;
            if (playlist.source === 'youtube') return [count, playlist.channel || 'Captured from YouTube'].join(' · ');
            return count;
          },
          locallyAvailablePlaylistCount() { const localIds = new Set(this.downloadedVideos.map(video => video.id)); return this.selectedPlaylist?.items?.filter(video => Number(video.downloaded) === 1 || localIds.has(video.id)).length || 0; },
          channelHandle() { return this.channelKey.startsWith('@') ? this.channelKey : `youtube.com/${this.channelKey}`; },
          channelIsLoading() { return this.channelLoading || ['opening', 'queued', 'collecting'].includes(this.channelCaptureStatus); },
          channelSkeletonCount() { return this.channelIsLoading ? Math.max(4, Math.min(12, 12 - this.channelVideos.length)) : 0; },
          channelCaptureMessage() {
            if (this.channelCaptureError) return this.channelCaptureError;
            const selectedCapture = this.channelCaptureFor(this.channelTab);
            if (selectedCapture?.phase === 'retrying') return selectedCapture.message || 'Retrying channel data delivery automatically…';
            if (selectedCapture?.status === 'paused' && selectedCapture.message) return selectedCapture.message;
            if (selectedCapture?.status === 'stale' && selectedCapture.message) return selectedCapture.message;
            if (this.channelCaptureStatus === 'offline') return 'Offline · showing channel details and videos already saved locally.';
            if (this.channelCaptureStatus === 'opening') return 'Opening this channel in a background YouTube tab…';
            if (this.channelCaptureStatus === 'queued') return 'This section is queued for background capture.';
            if (this.channelCaptureStatus === 'collecting') {
              const remaining = this.channelCaptures.filter(item => ['opening', 'queued', 'collecting'].includes(item.status)).length;
              return `Captured ${this.channelVideos.length} videos · collecting this section and ${Math.max(0, remaining - 1)} more in the background.`;
            }
            if (this.channelCaptureStatus === 'complete') {
              const remaining = this.channelCaptures.filter(item => ['opening', 'queued', 'collecting'].includes(item.status)).length;
              return remaining ? `This section is ready · YourTube is preloading ${remaining} more channel sections.` : `Channel ready · ${this.channelVideos.length} videos available.`;
            }
            if (this.channelCaptureStatus === 'paused') return 'Channel prefetch is paused. Select a section to resume it.';
            if (this.channelCaptureStatus === 'error') return 'This section could not be captured. Other sections will continue in the background.';
            return this.channelLoading ? 'Loading saved channel data…' : '';
          },
          downloadedVisibleVideos() { return this.downloadedVideosSorted.slice(0, this.downloadedVisibleRows * this.homepageRowSize('video')); },
          downloadedHasMoreVisible() { return this.downloadedVideosSorted.length > this.downloadedVisibleRows * this.homepageRowSize('video'); },
          downloadedVideosSorted() {
            const time = video => Date.parse(video.acquiredAt || video.seenAt || '') || 0;
            const publishedTime = video => this.publishedTimestamp(video);
            const filtered = this.downloadedVideosSourceFiltered.filter(video => this.downloadedKindFilter === 'all' || (this.downloadedKindFilter === 'shorts' ? video.kind === 'short' : video.kind !== 'short'));
            const durationSeconds = video => {
              const parts = String(video.duration || '').trim().split(':');
              if (parts.length < 2 || parts.length > 3 || parts.some(part => !/^\d+$/.test(part))) return null;
              const values = parts.map(Number);
              if (values.slice(1).some(value => value > 59)) return null;
              return values.reduce((total, value) => total * 60 + value, 0);
            };
            return [...filtered].sort((a, b) => {
              const localFirst = Number(b.downloaded) - Number(a.downloaded);
              if (localFirst) return localFirst;
              if (this.downloadSortOrder === 'oldest') return time(a) - time(b) || a.id.localeCompare(b.id);
              if (['publishedNewest', 'publishedOldest'].includes(this.downloadSortOrder)) {
                const left = publishedTime(a);
                const right = publishedTime(b);
                if (left === null || right === null) return left === right ? time(b) - time(a) : left === null ? 1 : -1;
                return (right - left) * (this.downloadSortOrder === 'publishedNewest' ? 1 : -1) || time(b) - time(a) || a.id.localeCompare(b.id);
              }
              if (this.downloadSortOrder === 'mostPlayed') return (Number(b.viewCount) || 0) - (Number(a.viewCount) || 0) || time(b) - time(a);
              if (this.downloadSortOrder === 'durationAscending' || this.downloadSortOrder === 'durationDescending') {
                const left = durationSeconds(a);
                const right = durationSeconds(b);
                if (left === null || right === null) return left === right ? time(b) - time(a) : left === null ? 1 : -1;
                const direction = this.downloadSortOrder === 'durationAscending' ? 1 : -1;
                return (left - right) * direction || time(b) - time(a) || a.id.localeCompare(b.id);
              }
              if (this.downloadSortOrder === 'autodeletion' && this.autoDeleteEnabled) {
                const expiry = video => { const value = Date.parse(video.expiresAt || ''); return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER; };
                return expiry(a) - expiry(b) || time(b) - time(a);
              }
              return time(b) - time(a) || a.id.localeCompare(b.id);
            });
          },
          downloadedChannelGroups() { return this.buildDownloadedGroups('channel'); },
          downloadedTopicGroups() { return this.buildDownloadedGroups('topic'); },
          downloadedVideosSourceFiltered() {
            const sourceRows = this.downloadedSourceFilter === 'all'
              ? this.downloadedVideos
              : this.downloadedVideos.filter(video => (video.sourceProvider || 'youtube') === this.downloadedSourceFilter);
            if (this.downloadedCollectionFilter === 'liked') return sourceRows.filter(video => Number(video.liked) === 1);
            if (this.downloadedCollectionFilter === 'kept') return sourceRows.filter(video => Number(video.kept) === 1);
            return sourceRows;
          },
          downloadedSourceCountBase() {
            let rows = this.downloadedVideos;
            if (this.downloadedCollectionFilter === 'liked') rows = rows.filter(video => Number(video.liked) === 1);
            if (this.downloadedCollectionFilter === 'kept') rows = rows.filter(video => Number(video.kept) === 1);
            if (this.downloadedKindFilter === 'videos') rows = rows.filter(video => video.kind !== 'short');
            if (this.downloadedKindFilter === 'shorts') rows = rows.filter(video => video.kind === 'short');
            return rows;
          },
          downloadedCollectionCountBase() {
            let rows = this.downloadedSourceFilter === 'all'
              ? this.downloadedVideos
              : this.downloadedVideos.filter(video => (video.sourceProvider || 'youtube') === this.downloadedSourceFilter);
            if (this.downloadedKindFilter === 'videos') rows = rows.filter(video => video.kind !== 'short');
            if (this.downloadedKindFilter === 'shorts') rows = rows.filter(video => video.kind === 'short');
            return rows;
          },
          downloadedCollectionCounts() {
            const sourceRows = this.downloadedCollectionCountBase;
            return {
              liked: sourceRows.filter(video => Number(video.liked) === 1).length,
              kept: sourceRows.filter(video => Number(video.kept) === 1).length
            };
          },
          downloadedSourceCounts() {
            const rows = this.downloadedSourceCountBase;
            const count = source => rows.filter(video => (video.sourceProvider || 'youtube') === source).length;
            return { all: rows.length, x: count('x'), yahoo: count('yahoo'), torrent: count('torrent'), youtube: count('youtube') };
          },
          downloadedAvailabilityCounts() {
            let rows = this.downloadedVideosSourceFiltered;
            if (this.downloadedKindFilter === 'videos') rows = rows.filter(video => video.kind !== 'short');
            if (this.downloadedKindFilter === 'shorts') rows = rows.filter(video => video.kind === 'short');
            return {
              local: rows.filter(video => Number(video.downloaded) === 1).length,
              previous: rows.filter(video => Number(video.downloaded) !== 1 && Number(video.previouslyDownloaded) === 1).length
            };
          },
          downloadedStorageDistribution() {
            const distribution = this.stats.storageDistribution || {};
            const storage = this.stats.mediaFolder?.storage || {};
            const totalBytes = Math.max(0, Number(distribution.totalBytes) || 0);
            const totalFiles = Math.max(0, Number(distribution.totalFiles) || 0);
            const locations = (Array.isArray(distribution.locations) ? distribution.locations : []).map(location => {
              const bytes = Math.max(0, Number(location.bytes) || 0);
              const files = Math.max(0, Number(location.files) || 0);
              const share = totalBytes ? bytes * 100 / totalBytes : totalFiles ? files * 100 / totalFiles : 0;
              return { ...location, bytes, files, share, percentLabel: `${Math.round(share)}%` };
            });
            const moveBusy = Boolean(this.storageMoveSubmitting || this.stats.mediaFolder?.requestedStorageDestination
              || ['detected', 'waiting', 'scanning', 'copying', 'finalizing'].includes(storage.state));
            return {
              totalBytes, totalFiles, locations,
              externalVolumeUnavailable: Boolean(distribution.externalVolumeUnavailable),
              externalVolumeAvailable: Boolean(this.stats.mediaFolder?.externalVolumeAvailable),
              preference: this.stats.mediaFolder?.storagePreference || 'external',
              requestedDestination: this.stats.mediaFolder?.requestedStorageDestination || '',
              moveBusy,
              lastMove: storage.lastMove || null,
              snapshotAt: distribution.externalSnapshotAt || ''
            };
          },
          downloadedStorageActivity() {
            const move = this.downloadedStorageDistribution.lastMove;
            if (!move) return null;
            const timestamp = move.completedAt || move.occurredAt || '';
            const parsed = Date.parse(timestamp);
            const dateLabel = Number.isFinite(parsed)
              ? new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(parsed)) + ' UTC'
              : 'Time unavailable';
            const destination = move.destination === 'external' ? 'the external drive' : 'this computer';
            return {
              timestamp, dateLabel,
              title: `Moved by ${move.actor === 'user' ? 'you' : 'YourTube'} to ${destination}`,
              details: `${this.formatCount(move.totalFiles)} assets · ${this.formatBytes(move.totalBytes)} · ${this.formatCount(move.moved)} moved · ${this.formatCount(move.deduplicated)} identical copies merged · ${this.formatCount(move.conflicts)} differing files kept at source${Number(move.keptLocal) ? ` · ${this.formatCount(move.keptLocal)} kept assets remain available locally` : ''}`,
              location: move.externalDirectory || move.activeDirectory || move.targetDirectory || '',
              volumeRoot: move.volumeRoot || ''
            };
          },
          downloadedKindCounts() {
            const shorts = this.downloadedVideosSourceFiltered.filter(video => video.kind === 'short').length;
            return {
              all: this.downloadedVideosSourceFiltered.length,
              videos: this.downloadedVideosSourceFiltered.length - shorts,
              shorts,
              channels: this.downloadedChannelGroups.filter(group => !group.unattributed).length,
              topics: this.downloadedTopicGroups.filter(group => !group.unattributed).length
            };
          },
          subscriptionsVisible() { return this.subscriptionsExpanded ? this.subscriptions : this.subscriptions.slice(0, 7); },
          localPlaylists() { return this.playlists.filter(playlist => playlist.source === 'local' && !['watch-later', 'daily-mix'].includes(playlist.kind)); },
          editablePlaylists() { return this.localPlaylists.filter(playlist => playlist.kind !== 'smart'); },
          youtubePlaylists() { return this.playlists.filter(playlist => playlist.source === 'youtube'); },
          dailyMixVideos() { const items = Array.isArray(this.dailyMix?.items) ? this.dailyMix.items : []; const downloadedIds = new Set(this.downloadedVideos.map(video => video.id)); const currentItems = items.map(video => downloadedIds.has(video.id) ? { ...video, downloaded: 1 } : video); return this.networkMode === 'online' ? currentItems : currentItems.filter(video => Number(video.downloaded) === 1); },
          dailyMixLocalCount() { return this.dailyMixVideos.filter(video => Number(video.downloaded) === 1).length; },
          downloadedFeedVideos() { return this.matching(Array.isArray(this.downloadedVideos) ? this.downloadedVideos : []); },
          magicPlaylists() { return Array.isArray(this.magicPlaylistCards) ? this.magicPlaylistCards : []; },
          homepageMagicAssignments() {
            const groups = [];
            if (this.forYouVideos.length) groups.push('for-you');
            for (const section of this.capturedHomepageSections) if (section.kind !== 'shorts' && section.videos.length) groups.push(`captured-${section.key}`);
            if (!groups.length) return {};
            const assigned = {};
            this.magicPlaylists.forEach((playlist, index) => {
              const key = groups[index % groups.length];
              (assigned[key] ||= []).push(playlist);
            });
            return assigned;
          },
          homepageFeedSections() {
            const byId = new Map((Array.isArray(this.videos) ? this.videos : []).map(video => [video.id, video]));
            const sections = Array.isArray(this.homepageLayout?.sections) ? this.homepageLayout.sections : [];
            return [...sections].sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0)).map(section => ({
              ...section,
              videos: [...(Array.isArray(section.placements) ? section.placements : [])].sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0)).map(placement => {
                const video = byId.get(placement.id);
                if (!this.isRecommendationVisible(video) || Number(video.downloaded) === 1 || ['x', 'yahoo'].includes(String(video.sourceProvider || '').toLowerCase())) return null;
                return { ...video, mixId: placement.mixId || '', homepageSectionKey: section.key };
              }).filter(Boolean)
            }));
          },
          capturedHomepageSections() { return this.homepageFeedSections.filter(section => section.kind !== 'for-you' && section.videos.length); },
          externalHomepageGroups() {
            const providers = [
              { key: 'x', title: 'From X', source: 'X' },
              { key: 'yahoo', title: 'Yahoo Finance', source: 'Yahoo Finance' }
            ];
            const timestamp = video => Date.parse(video.sourceSeenAt || video.seenAt || video.acquiredAt || '') || 0;
            return providers.map(provider => {
              const topicSelected = provider.key === 'x' && Boolean(this.xHomepageTopic);
              const feed = topicSelected ? this.xHomepageTopicFeed : this.externalHomeFeeds[provider.key];
              const videos = feed.videos;
              const items = this.matching(videos.filter(video =>
                String(video.sourceProvider || '').toLowerCase() === provider.key &&
                (topicSelected || Number(video.downloaded) !== 1) && this.isRecommendationVisible(video)
              )).sort((a, b) => timestamp(b) - timestamp(a) || String(a.id).localeCompare(String(b.id)));
              return { ...provider, ...feed, videos: items, newestAt: timestamp(items[0] || {}) };
            }).filter(group => group.videos.length || group.error || (group.key === 'x' && this.xHomepageTopics.length))
              .sort((a, b) => b.newestAt - a.newestAt || a.key.localeCompare(b.key));
          },
          normalVideos() { return this.matching((Array.isArray(this.videos) ? this.videos : []).filter(video => Number(video.downloaded) !== 1 && this.isRecommendationVisible(video) && video.kind !== 'short' && String(video.sourceProvider || '').toLowerCase() !== 'x' && String(video.sourceProvider || '').toLowerCase() !== 'yahoo' && video.section === 'home')); },
          forYouVideos() {
            const sections = this.homepageFeedSections;
            const captured = sections.find(section => section.kind === 'for-you' || section.key === 'for-you');
            const placedIds = new Set(sections.flatMap(section => section.videos.map(video => video.id)));
            // Automatic stub acquisition updates the video library without replacing
            // YouTube's captured layout. Surface those fresh cards until a later layout
            // capture gives them an explicit placement.
            const unplaced = this.normalVideos.filter(video => !placedIds.has(video.id));
            const candidates = captured
              ? [...unplaced, ...captured.videos]
              : sections.length ? [...unplaced] : [...this.normalVideos];
            const videos = this.matching(candidates);
            if (!this.forYouAgeFilter) return videos;
            const cutoff = Date.now() - 2 * 86_400_000;
            return videos.map((video, index) => ({ video, index, grabbedAt: Date.parse(video.sourceSeenAt || video.seenAt || video.acquiredAt || '') }))
              .filter(item => Number.isFinite(item.grabbedAt) && (this.forYouAgeFilter === 'older' ? item.grabbedAt < cutoff : item.grabbedAt >= cutoff))
              .sort((a, b) => b.grabbedAt - a.grabbedAt || a.index - b.index)
              .map(item => item.video);
          },
          shortsPageVideos() {
            const localById = new Map((this.downloadedVideos || []).map(video => [video.id, video]));
            const byId = new Map((this.shortsVideos || []).filter(video => video?.kind === 'short' && !video.notInterested && !video.channelBlocked
              && this.shortsPlatforms?.[String(video.sourceProvider || 'youtube').toLowerCase()] !== false).map(video => {
              const local = localById.get(video.id) || {};
              return [video.id, {
                ...local,
                ...video,
                viewCount: Number(video.viewCount ?? local.viewCount ?? 0),
                downloaded: localById.has(video.id) || Number(video.downloaded) === 1 ? 1 : 0
              }];
            }));
            const videos = [...byId.values()];
            if (this.networkMode === 'online' && this.shortsSource === 'live') {
              if (this.liveShortsPlaylistActive) {
                const byVideoId = new Map(videos.map(video => [video.id, video]));
                return this.liveShortsPlaylistIds.map(id => byVideoId.get(id)).filter(video => video && !video.deferredFromShorts);
              }
              const sessionIds = new Set(this.liveShortsSessionIds);
              return videos.filter(video => !video.deferredFromShorts && Number(video.viewCount) === 0 && (Number(video.downloaded) !== 1 || (
                sessionIds.has(video.id) && Number.isFinite(Date.parse(video.lastAcquiredAt || video.acquiredAt || '')) &&
                Date.parse(video.lastAcquiredAt || video.acquiredAt) >= this.shortsLiveSessionStartedAt
              ))).sort((a, b) => {
                const seenAt = video => Date.parse(Number(video.downloaded) === 1 ? video.lastAcquiredAt || video.acquiredAt || '' : video.seenAt || video.sourceSeenAt || '') || 0;
                return seenAt(b) - seenAt(a) || String(a.id).localeCompare(String(b.id));
              });
            }
            return videos.filter(video => Number(video.downloaded) === 1).sort((a, b) => {
              const acquiredAt = video => Date.parse(video.acquiredAt || video.seenAt || video.sourceSeenAt || '') || 0;
              return acquiredAt(b) - acquiredAt(a) || String(a.id).localeCompare(String(b.id));
            });
          },
          likedMediaRows() {
            const rows = [];
            const shorts = this.likedVideos.filter(video => video.kind === 'short');
            const videos = this.likedVideos.filter(video => video.kind !== 'short');
            if (shorts.length) rows.push({ key: 'shorts', title: 'Shorts', items: shorts });
            if (videos.length) rows.push({ key: 'videos', title: 'Videos', items: videos });
            return rows;
          },
          keptMediaRows() {
            const rows = [];
            const shorts = this.keptVideos.filter(video => video.kind === 'short');
            const videos = this.keptVideos.filter(video => video.kind !== 'short');
            if (videos.length) rows.push({ key: 'videos', title: 'Videos', items: videos });
            if (shorts.length) rows.push({ key: 'shorts', title: 'Shorts', items: shorts });
            return rows;
          }
        },
        created() {
          this.keptVideos = [];
          this.keptLoading = false;
          this.keptError = '';
          this.keptLoadToken = 0;
          this.keptLoadedAt = 0;
          this.storageMoveSubmitting = false;
          this.reconciliationLoading = false;
          this.reconciliationSavingId = '';
          this.reconciliationError = '';
          this.reconciliationSummary = { items: [], pendingCount: 0, preservedCount: 0, historicalConflictCount: 0, externalVolumeAvailable: false, storagePreference: 'external' };
          this.reconciliationConflictId = '';
          this.reconciliationItem = null;
          this.reconciliationHistory = [];
          this.reconciliationRequestToken = 0;
          this.reconciliationBulkBusy = false;
          this.reconciliationBulkResult = '';
          try {
            const savedCollectionFilter = localStorage.getItem('yourtube-downloaded-collection-filter');
            this.downloadedCollectionFilter = ['liked', 'kept'].includes(savedCollectionFilter) ? savedCollectionFilter : 'all';
          } catch { this.downloadedCollectionFilter = 'all'; }
        },
        watch: {
          networkMode(mode, previous) {
            const previousShortsSource = this.shortsSource;
            if (mode !== 'online') this.shortsSource = 'local';
            else if (previous !== 'online') {
              try { this.shortsSource = localStorage.getItem('yourtube-shorts-source') === 'local' ? 'local' : 'live'; } catch { this.shortsSource = 'live'; }
            }
            if (this.shortsSource !== previousShortsSource) this.clearLiveShortsPlaylistState();
          },
          networkNotice(value) {
            if (!value) { this.scheduleNoticeDismissal('networkNotice', '', 0); return; }
            if (value === this.dismissedNetworkNotice) { this.networkNotice = ''; return; }
            if (this.dismissedNetworkNotice && value !== this.dismissedNetworkNotice) this.dismissedNetworkNotice = '';
            if (value.includes('HTTP 429') || value.includes('YourTube local server is unreachable')) {
              this.scheduleNoticeDismissal('networkNotice', '', 0);
              return;
            }
            this.scheduleNoticeDismissal('networkNotice', value, 5500);
          },
          playlistRedownloadResult(value) { this.scheduleNoticeDismissal('playlistRedownloadResult', value, 7000); },
          mediaStorageNoticeKey(value) {
            this.scheduleMediaStorageNoticeDismissal(value);
            const notice = this.mediaStorageNotice;
            if (notice && ['completed', 'error', 'unavailable', 'available'].includes(notice.state)) {
              window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
                id: `storage:${notice.id}`, title: notice.title, detail: notice.detail,
                tone: notice.state === 'error' ? 'error' : notice.state === 'unavailable' ? 'warning' : 'success',
                href: '/downloads'
              } }));
            }
          },
          'stats.mediaFolder.storage.capacity.full'(full, previous) {
            if (full) window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
              id: 'external-drive-full', title: 'External drive is out of space',
              detail: 'New downloads will use local storage until space is available.', tone: 'warning', href: '/downloads'
            } }));
            else if (full === false && previous) window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
              id: 'external-drive-full', title: 'External drive space available',
              detail: 'YourTube can use the external drive again.', tone: 'success', href: '/downloads'
            } }));
          }
        },
          async mounted() {
            const requestedView = new URLSearchParams(location.search).get('view');
            const reconciliationRoute = location.pathname.match(/^\/reconcile(?:\/([0-9a-f-]{36}))?\/?$/i);
            if (reconciliationRoute) {
              this.currentView = 'reconcile';
              this.reconciliationConflictId = reconciliationRoute[1] || '';
            }
            if (requestedView === 'live') { this.currentView = 'home'; this.activeChip = 'live'; }
            else if (!reconciliationRoute && ['downloaded', 'history', 'liked', 'kept', 'playlists', 'status', 'search'].includes(requestedView)) this.currentView = requestedView;
            try { this.shortsSource = localStorage.getItem('yourtube-shorts-source') === 'local' ? 'local' : 'live'; } catch {}
            try { this.stats.dismissedStorageNoticeId = localStorage.getItem('yourtube-media-storage-dismissed-v1') || ''; } catch {}
            try {
              const savedStart = Number(sessionStorage.getItem('yourtube-live-shorts-started-at'));
              this.shortsLiveSessionStartedAt = Number.isFinite(savedStart) && savedStart > 0 ? savedStart : Date.now();
              sessionStorage.setItem('yourtube-live-shorts-started-at', String(this.shortsLiveSessionStartedAt));
              const savedIds = JSON.parse(sessionStorage.getItem('yourtube-live-shorts-ids') || '[]');
              this.liveShortsSessionIds = Array.isArray(savedIds) ? savedIds.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))) : [];
              const savedPlaylist = sessionStorage.getItem('yourtube-live-shorts-playlist-ids');
              if (savedPlaylist !== null) {
                const parsedPlaylist = JSON.parse(savedPlaylist);
                this.liveShortsPlaylistIds = Array.isArray(parsedPlaylist) ? [...new Set(parsedPlaylist.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))))] : [];
                this.liveShortsPlaylistActive = true;
              }
            } catch { this.shortsLiveSessionStartedAt = Date.now(); }
            window.__yourtubeLiveShortsSessionStartedAt = this.shortsLiveSessionStartedAt;
            window.__yourtubeLiveShortsSessionIds = this.liveShortsSessionIds.slice();
            window.addEventListener('yourtube-shorts-source-change', event => {
              const source = event.detail?.source === 'youtube' ? 'live' : event.detail?.source;
              if (['local', 'live'].includes(source)) {
                if (source !== this.shortsSource) this.clearLiveShortsPlaylistState();
                this.shortsSource = source;
                if (this.shortsSource === 'live' && !document.querySelector('.yourtube-player-route:not([hidden])')) {
                  this.addLiveShortsSessionItems(this.shortsVideos);
                  void this.loadShorts();
                }
              }
            });
            window.addEventListener('yourtube-shorts-live-session-update', event => {
              const ids = Array.isArray(event.detail?.ids) ? event.detail.ids : [];
              this.liveShortsSessionIds = [...new Set(ids.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))))];
              window.__yourtubeLiveShortsSessionIds = this.liveShortsSessionIds.slice();
              try { sessionStorage.setItem('yourtube-live-shorts-ids', JSON.stringify(this.liveShortsSessionIds)); } catch {}
            });
            window.addEventListener('yourtube-shorts-live-playlist-update', event => {
              const ids = Array.isArray(event.detail?.ids) ? event.detail.ids : [];
              this.liveShortsPlaylistIds = [...new Set(ids.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))))];
              this.liveShortsPlaylistActive = Boolean(event.detail?.active);
            });
            window.addEventListener('yourtube-shorts-platforms-change', event => {
              this.shortsPlatforms = event.detail;
              if (this.shortsSource === 'live') this.mergeLiveShortsPlaylist(this.shortsVideos);
            });
            window.addEventListener('storage', event => {
              if (event.key === 'yourtube-shorts-source') {
                const nextSource = event.newValue === 'local' ? 'local' : 'live';
                if (nextSource !== this.shortsSource) this.clearLiveShortsPlaylistState();
                this.shortsSource = nextSource;
                if (this.shortsSource === 'live' && !document.querySelector('.yourtube-player-route:not([hidden])')) void this.loadShorts();
              }
            });
            const channelRoute = location.pathname.match(/^\/channel\/([^/]+)(?:\/(home|videos|shorts|streams|playlists|community))?\/?$/);
            if (channelRoute) {
              try { this.channelKey = decodeURIComponent(channelRoute[1]); } catch { this.channelKey = ''; }
              if (this.channelKey && /^(?:@[\p{L}\p{N}._-]{3,100}|channel\/UC[A-Za-z0-9_-]{20,32}|(?:user|c)\/[\p{L}\p{N}._-]{1,100})$/u.test(this.channelKey)) {
                this.currentView = 'channel';
                this.channelTab = channelRoute[2] || 'videos';
              } else this.channelKey = '';
            }
            const requestedPlaylist = new URLSearchParams(location.search).get('playlist') || '';
            if (requestedView === 'playlists' && requestedPlaylist) this.selectedPlaylistId = requestedPlaylist;
            try {
              const savedSort = localStorage.getItem('yourtube-downloaded-sort');
              if (['newest', 'oldest', 'publishedNewest', 'publishedOldest', 'mostPlayed', 'autodeletion', 'durationAscending', 'durationDescending'].includes(savedSort)) this.downloadSortOrder = savedSort;
              const savedKindFilter = localStorage.getItem('yourtube-downloaded-kind-filter');
              if (['all', 'videos', 'shorts', 'channel', 'topic'].includes(savedKindFilter)) this.downloadedKindFilter = savedKindFilter;
              const savedSourceFilter = localStorage.getItem('yourtube-downloaded-source-filter');
              if (['all', 'youtube', 'x', 'yahoo', 'torrent'].includes(savedSourceFilter)) this.downloadedSourceFilter = savedSourceFilter;
              if (this.downloadedKindFilter !== 'videos' && ['durationAscending', 'durationDescending'].includes(this.downloadSortOrder)) this.downloadSortOrder = 'newest';
              if (localStorage.getItem('yourtube-search-source') === 'local') this.searchSource = 'local';
            } catch {}
            this.backgroundTrafficPaused = Boolean(window.yourtubeBackgroundTraffic?.paused);
            this.syncBackgroundTrafficPolling();
            // The visible header must follow server mode even when background work is paused.
            this.modePollTimer = setInterval(() => void this.pollModeStatus(), 3000);
            await this.refreshMode();
            this.backgroundTrafficPaused = Boolean(window.yourtubeBackgroundTraffic?.paused);
            window.addEventListener('yourtube-background-traffic-change', this.onBackgroundTrafficChange);
            window.addEventListener('yourtube-local-status', this.onSharedLocalStatus);
            void this.refreshMediaStorageStatus(false);
            window.addEventListener('message', this.onChannelExtensionMessage);
            window.addEventListener('message', this.onPlaylistExtensionMessage);
            window.addEventListener('resize', this.onHomeResize, { passive: true });
            if (requestedView === 'shorts') {
              void this.refresh(true);
              await this.openShortsFeed({ replace: true });
            } else {
              await this.refresh(true);
              await this.loadDailyMix();
              if (requestedView === 'live' && !this.homepageCategoryLoading && !this.homepageCategoryVideos.length) {
                await this.loadHomepageCategory(true);
              }
            }
            if (this.currentView === 'history') await this.ensureHistoryLoaded();
            if (this.currentView === 'liked') await this.loadLikedVideos();
            if (this.currentView === 'kept') await this.loadKeptVideos();
            if (this.currentView === 'reconcile') {
              if (this.reconciliationConflictId) await this.loadReconciliationItem(this.reconciliationConflictId);
              else await this.loadReconciliation();
            } else void this.loadReconciliation();
            if (this.currentView === 'channel') await this.startChannelCapture(this.channelKey, this.channelTab);
            if (this.currentView === 'playlists') await this.loadPlaylists(this.selectedPlaylistId);
            const initialSearchQuery = new URLSearchParams(location.search).get('q')?.trim() || '';
            if (requestedView === 'search' && initialSearchQuery.length >= 2) {
              this.query = initialSearchQuery;
              this.onSearchInput();
            }
            this.syncBackgroundTrafficPolling();
            window.addEventListener('pageshow', this.onPageResume);
            window.addEventListener('focus', this.onPageResume);
            window.addEventListener('popstate', this.onAppPopState);
            document.addEventListener('visibilitychange', this.onVisibilityChange);
            this.searchOutsideHandler = event => {
              const search = document.querySelector('#watch-search');
              if (search && !search.contains(event.target)) this.finishSearchFlow();
            };
            document.addEventListener('click', this.searchOutsideHandler);
          },
          beforeUnmount() {
            clearInterval(this.modePollTimer);
            ['index:refresh', 'index:mode', 'index:background-queue', 'index:channel-capture', 'index:playlist-capture']
              .forEach(id => window.yourtubeBackgroundTraffic?.cancel(id));
            clearInterval(this.searchPollTimer);
            clearTimeout(this.searchDebounceTimer);
            clearTimeout(this.searchCollectionTimer);
            clearTimeout(this.searchLivePollTimer);
            clearTimeout(this.searchHistoryTimer);
            clearTimeout(this.channelOpenTimeout);
            clearTimeout(this.playlistCaptureTimeout);
            Object.values(this.noticeTimers).forEach(clearTimeout);
            if (this.searchOutsideHandler) document.removeEventListener('click', this.searchOutsideHandler);
            window.removeEventListener('message', this.onChannelExtensionMessage);
            window.removeEventListener('message', this.onPlaylistExtensionMessage);
            window.removeEventListener('resize', this.onHomeResize);
            window.removeEventListener('yourtube-background-traffic-change', this.onBackgroundTrafficChange);
            window.removeEventListener('yourtube-local-status', this.onSharedLocalStatus);
            window.removeEventListener('pageshow', this.onPageResume);
            window.removeEventListener('focus', this.onPageResume);
            window.removeEventListener('popstate', this.onAppPopState);
            document.removeEventListener('visibilitychange', this.onVisibilityChange);
          },
        methods: {
          applyNetworkNotice(state) {
            this.networkNotice = state.connectivityNotice || '';
            this.youtubeRateLimit = state.youtubeRateLimit || (state.youtubeRateLimitedUntil ? { until: state.youtubeRateLimitedUntil } : null);
          },
          searchCacheKey(term, source = this.activeSearchSource) {
            return `${source}:${String(term || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`;
          },
          readSearchCache(key) {
            let stored = '{}';
            try { stored = localStorage.getItem('yourtube-search-results-v2') || sessionStorage.getItem('yourtube-search-results-v2') || '{}'; } catch {}
            try { this.searchResultCache = JSON.parse(stored) || {}; }
            catch { this.searchResultCache = {}; }
            const cached = this.searchResultCache[key];
            if (!cached || !Array.isArray(cached.videos) || Date.now() - Number(cached.savedAt || 0) > 15000) return null;
            const normalizeVideos = videos => Array.isArray(videos)
              ? videos.map(video => ({ ...video, channel: normalizeChannelDisplay(video?.channel) || video?.channel || '' }))
              : videos;
            cached.videos = normalizeVideos(cached.videos);
            cached.localVideos = normalizeVideos(cached.localVideos);
            return cached;
          },
          saveSearchCache() {
            if (!this.searchTerm || !this.searchSessionId) return;
            const entries = this.searchResultCache || (this.searchResultCache = {});
            const key = this.searchCacheKey(this.searchTerm, this.activeSearchSource);
            const entry = {
              searchId: this.searchSessionId,
              videos: this.searchVideos.slice(0, 80), offset: Math.min(this.searchOffset, 80),
              total: this.searchTotal, hasMore: this.searchHasMore,
              complete: this.searchSessionComplete,
              localVideos: this.localSearchPreview.slice(0, 4), localTotal: this.localSearchTotal
            };
            const previous = entries[key];
            if (previous && Object.keys(entry).every(field => JSON.stringify(previous[field]) === JSON.stringify(entry[field]))) return;
            entries[key] = { savedAt: Date.now(), ...entry };
            const recent = Object.entries(entries).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 12);
            this.searchResultCache = Object.fromEntries(recent);
            const serialized = JSON.stringify(this.searchResultCache);
            try { localStorage.setItem('yourtube-search-results-v2', serialized); } catch {}
            try { sessionStorage.setItem('yourtube-search-results-v2', serialized); } catch {}
          },
          scheduleNoticeDismissal(key, value, delay) {
            clearTimeout(this.noticeTimers[key]);
            delete this.noticeTimers[key];
            if (value == null || value === '') return;
            const expectedValue = value;
            if (key === 'playlistRedownloadResult') this.$nextTick(() => {
              if (this[key] === expectedValue) window.yourtubeNoticeCountdown?.start(this.$refs.playlistRedownloadNotice, delay);
            });
            this.noticeTimers[key] = setTimeout(() => {
              if (this[key] !== expectedValue) return;
              if (key === 'networkNotice') this.dismissedNetworkNotice = String(expectedValue);
              this[key] = key === 'playlistRedownloadResult' ? null : '';
              delete this.noticeTimers[key];
            }, delay);
          },
          scheduleMediaStorageNoticeDismissal(key) {
            clearTimeout(this.noticeTimers.mediaStorageNotice);
            delete this.noticeTimers.mediaStorageNotice;
            const notice = this.mediaStorageNotice;
            if (!key || !notice) {
              this.mediaStorageNoticeCompact = false;
              return;
            }
            this.mediaStorageNoticeCompact = false;
            if (notice.dismissible) {
              const duration = ['error', 'unavailable'].includes(notice.state) ? 25000 : 15000;
              this.$nextTick(() => {
                if (this.mediaStorageNoticeKey === key) window.yourtubeNoticeCountdown?.start(this.$refs.mediaStorageNotice, duration);
              });
              this.noticeTimers.mediaStorageNotice = setTimeout(() => {
                if (this.mediaStorageNotice?.id === notice.id) this.dismissMediaStorageNotice();
              }, duration);
            } else {
              window.yourtubeNoticeCountdown?.clear(this.$refs.mediaStorageNotice);
              if (notice.state === 'unavailable') return;
              this.noticeTimers.mediaStorageNotice = setTimeout(() => {
                if (this.mediaStorageNoticeKey === key) this.mediaStorageNoticeCompact = true;
              }, 12000);
            }
          },
          toggleMediaStorageNotice() {
            this.mediaStorageNoticeCompact = !this.mediaStorageNoticeCompact;
            if (!this.mediaStorageNoticeCompact) this.scheduleMediaStorageNoticeDismissal(this.mediaStorageNoticeKey);
          },
          openVideoCard(video, event) {
            if (!video?.id || (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey))) return;
            const url = event?.currentTarget?.href || (video.kind === 'short'
              ? `/shorts/${encodeURIComponent(video.id)}?yourtubeShortsSelection=direct`
              : `/watch/${encodeURIComponent(video.id)}`);
            this.primeLocalPlayback(video);
            if (this.searchSessionId && !this.searchSelectionRecorded) {
              this.recordSearchSelection(video.id, event, url);
              return;
            }
            window.yourtubeNavigate?.(url) || location.assign(url);
          },
          primeLocalPlayback(video) {
            if (!video?.id || Number(video.downloaded) !== 1) {
              window.__yourtubePrefetchedLocalMedia = null;
              return;
            }
            window.__yourtubePrefetchedLocalMedia = {
              id: String(video.id),
              downloaded: 1,
              title: video.title || video.id,
              channel: video.channel || '',
              channelKey: video.channelKey || '',
              thumbnail: video.thumbnail || '',
              avatar: video.avatar || '',
              duration: video.duration || '',
              viewCount: Number(video.viewCount) || 0,
              currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : undefined,
              mediaExtension: video.mediaExtension || ''
            };
          },
          thumbnailError(event, video) {
            const image = event.currentTarget;
            if (image.dataset.placeholderTried) image.remove();
            else { image.dataset.placeholderTried = 'true'; image.src = '/image-placeholder.svg'; }
          },
          async loadPlaylists(selectedId = '') {
            const token = ++this.playlistLoadToken;
            this.cancelBackgroundPoll('index:playlist-capture');
            this.playlistPollTimer = null;
            clearTimeout(this.playlistCaptureTimeout);
            this.playlistCaptureTimeout = null;
            if (this.selectedPlaylistId !== (selectedId || '')) {
              this.playlistCaptureStatus = '';
              this.playlistCaptureError = '';
              this.playlistCaptureRequestId = '';
              this.playlistCaptureRequestedId = '';
            }
            this.playlistLoading = true;
            try {
              const response = await fetch(`/api/playlists?refresh=${Date.now()}`, { cache: 'no-store' });
              const rows = await response.json();
              if (!response.ok) throw new Error(rows.error || 'Playlists could not be loaded.');
              if (token !== this.playlistLoadToken) return;
              this.playlists = Array.isArray(rows) ? rows : [];
              this.selectedPlaylistId = selectedId || '';
              if (selectedId) {
                const detailResponse = await fetch(`/api/playlists/${encodeURIComponent(selectedId)}?refresh=${Date.now()}`, { cache: 'no-store' });
                const detail = await detailResponse.json();
                if (!detailResponse.ok) throw new Error(detail.error || 'Playlist could not be opened.');
                if (token !== this.playlistLoadToken) return;
                this.selectedPlaylist = detail;
              } else this.selectedPlaylist = null;
              this.error = '';
            } catch (error) {
              if (token === this.playlistLoadToken) this.error = error.message || 'Playlists could not be loaded.';
            } finally {
              if (token === this.playlistLoadToken) this.playlistLoading = false;
            }
            if (token === this.playlistLoadToken && this.currentView === 'playlists' && selectedId && this.selectedPlaylist?.source === 'youtube' && !this.selectedPlaylist.isComplete) {
              this.beginPlaylistHydration(selectedId, token);
            }
          },
          async redownloadPlaylist() {
            const playlist = this.selectedPlaylist;
            if (!playlist?.id || !playlist.items?.length || this.playlistRedownloadLoading || this.networkMode !== 'online') return;
            this.playlistRedownloadLoading = true;
            this.playlistRedownloadResult = null;
            this.playlistOperationError = '';
            this.playlistRedownloadPlaylistId = playlist.id;
            this.playlistOperationPlaylistId = playlist.id;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}/redownload`, { method: 'POST' });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'This playlist could not be queued for download.');
              this.playlistRedownloadResult = result;
              await this.loadPlaylists(playlist.id);
            } catch (error) {
              this.playlistOperationError = error.message || 'This playlist could not be queued for download.';
            } finally { this.playlistRedownloadLoading = false; }
          },
          async duplicatePlaylist() {
            const playlist = this.selectedPlaylist;
            if (!playlist?.id || this.playlistDuplicating) return;
            this.playlistDuplicating = true;
            this.playlistOperationError = '';
            this.playlistOperationPlaylistId = playlist.id;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}/duplicate`, { method: 'POST' });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'This playlist could not be duplicated.');
              await this.loadPlaylists(result.id);
            } catch (error) {
              this.playlistOperationError = error.message || 'This playlist could not be duplicated.';
            } finally { this.playlistDuplicating = false; }
          },
          async loadDailyMix() {
            if (this.dailyMixLoadPromise) return this.dailyMixLoadPromise;
            this.dailyMixLoading = true;
            this.dailyMixLoadPromise = (async () => {
              try {
                const response = await fetch(`/api/daily-mix?refresh=${Date.now()}`, { cache: 'no-store' });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || 'Your Daily Mix could not be prepared.');
                this.dailyMix = result;
                this.dailyMixError = '';
              } catch (error) { this.dailyMixError = error.message || 'Your Daily Mix could not be prepared.'; }
              finally { this.dailyMixLoading = false; this.dailyMixLoadPromise = null; }
            })();
            return this.dailyMixLoadPromise;
          },
          async openDailyMix() {
            await this.loadDailyMix();
            if (!this.dailyMix?.id) { this.actionNotice = this.dailyMix?.message || this.dailyMixError || 'Your Daily Mix is not available yet.'; return; }
            await this.openPlaylist(this.dailyMix.id);
          },
          async playDailyMix() {
            await this.openDailyMix();
            if (this.selectedPlaylist?.kind !== 'daily-mix' || !this.selectedPlaylist.items?.length) return;
            if (this.networkMode === 'online') this.playPlaylist(0);
            else this.playLocallyAvailablePlaylist();
          },
          beginPlaylistHydration(id, token = this.playlistLoadToken) {
            if (id !== this.selectedPlaylistId || this.selectedPlaylist?.source !== 'youtube' || this.selectedPlaylist.isComplete) return;
            this.playlistPollTimer = window.yourtubeBackgroundTraffic?.schedule('index:playlist-capture', () => this.refreshSelectedPlaylist(this.selectedPlaylistId, this.playlistLoadToken), {
              key: `playlist-capture:${id}`, intervalMs: 2500, cooldownMs: 2200,
              enabled: () => !this.backgroundTrafficPaused && !document.querySelector('.yourtube-player-route:not([hidden])')
                && this.currentView === 'playlists' && this.selectedPlaylistId === id && !this.selectedPlaylist?.isComplete,
              initialDelayMs: 700, resumeDelayMs: 1000
            });
            if (this.networkMode === 'online') this.requestPlaylistCapture(id);
            else this.playlistCaptureStatus = 'offline';
          },
          async refreshSelectedPlaylist(id, token = this.playlistLoadToken) {
            if (this.backgroundTrafficPaused || this.playlistPollInFlight || token !== this.playlistLoadToken || this.currentView !== 'playlists' || id !== this.selectedPlaylistId) return;
            this.playlistPollInFlight = true;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(id)}?refresh=${Date.now()}`, { cache: 'no-store' });
              const detail = await response.json();
              if (!response.ok || token !== this.playlistLoadToken || id !== this.selectedPlaylistId) return;
              this.selectedPlaylist = detail;
              if (detail.isComplete) {
                this.playlistCaptureStatus = 'complete';
                this.playlistCaptureError = '';
                this.cancelBackgroundPoll('index:playlist-capture');
                this.playlistPollTimer = null;
              }
            } catch {} finally { this.playlistPollInFlight = false; }
          },
          requestPlaylistCapture(id, force = false) {
            if (!id || this.selectedPlaylist?.source !== 'youtube' || this.selectedPlaylist.isComplete) return;
            if (this.networkMode !== 'online') {
              this.playlistCaptureStatus = 'offline';
              return;
            }
            if (!force && this.playlistCaptureRequestedId === id && ['opening', 'capturing'].includes(this.playlistCaptureStatus)) return;
            clearTimeout(this.playlistCaptureTimeout);
            const requestId = crypto.randomUUID();
            this.playlistCaptureRequestedId = id;
            this.playlistCaptureRequestId = requestId;
            this.playlistCaptureStatus = 'opening';
            this.playlistCaptureError = '';
            window.postMessage({ type: 'yourtube:collect-playlist', playlistId: id, requestId }, location.origin);
            this.playlistCaptureTimeout = setTimeout(() => {
              if (this.playlistCaptureRequestId === requestId && this.playlistCaptureStatus === 'opening') {
                this.playlistCaptureStatus = 'error';
                this.playlistCaptureError = 'The extension did not acknowledge the background capture. Check that YourTube Local Feed is enabled in Chrome.';
              }
            }, 20000);
          },
          retryPlaylistCapture() {
            this.requestPlaylistCapture(this.selectedPlaylistId, true);
          },
          onPlaylistExtensionMessage(event) {
            if (event.source !== window || event.origin !== location.origin) return;
            const message = event.data;
            if (message?.type === 'yourtube:playlist-opened') {
              if (message.playlistId !== this.selectedPlaylistId || message.requestId !== this.playlistCaptureRequestId) return;
              clearTimeout(this.playlistCaptureTimeout);
              this.playlistCaptureTimeout = null;
              if (message.result?.ok) {
                this.playlistCaptureRequestId = message.result.requestId || message.requestId;
                this.playlistCaptureStatus = 'capturing';
                this.playlistCaptureError = '';
              } else {
                this.playlistCaptureStatus = this.networkMode === 'online' ? 'error' : 'offline';
                this.playlistCaptureError = message.result?.error || 'The extension could not open a background YouTube tab.';
              }
              return;
            }
            if (message?.type !== 'yourtube:playlist-capture-finished' || message.playlistId !== this.selectedPlaylistId || message.requestId !== this.playlistCaptureRequestId) return;
            this.playlistCaptureStatus = message.complete ? 'syncing' : 'finished';
            this.playlistCaptureError = message.complete ? '' : message.error || `YouTube stopped loading after ${Number(message.itemCount) || 0} playlist items.`;
            this.refreshSelectedPlaylist(this.selectedPlaylistId, this.playlistLoadToken);
          },
          async openPlaylist(id) {
            if (this.selectedPlaylistId !== id) {
              this.cancelBackgroundPoll('index:playlist-capture');
              clearTimeout(this.playlistCaptureTimeout);
              this.playlistCaptureStatus = '';
              this.playlistCaptureError = '';
              this.playlistCaptureRequestId = '';
              this.playlistCaptureRequestedId = '';
            }
            this.currentView = 'playlists';
            this.selectedPlaylistId = id;
            const target = new URL('/', location.origin);
            target.searchParams.set('view', 'playlists');
            target.searchParams.set('playlist', id);
            history.replaceState({}, '', target);
            await this.loadPlaylists(id);
          },
          async closePlaylist() {
            this.cancelBackgroundPoll('index:playlist-capture');
            clearTimeout(this.playlistCaptureTimeout);
            this.playlistPollTimer = null;
            this.selectedPlaylistId = '';
            this.selectedPlaylist = null;
            this.playlistCaptureStatus = '';
            this.playlistCaptureError = '';
            this.playlistCaptureRequestId = '';
            this.playlistCaptureRequestedId = '';
            const target = new URL('/', location.origin);
            target.searchParams.set('view', 'playlists');
            history.replaceState({}, '', target);
            await this.loadPlaylists();
          },
          async createPlaylist() {
            const title = this.newPlaylistTitle.trim();
            if (!title) return;
            try {
              const payload = this.playlistCreateKind === 'smart'
                ? { title, kind: 'smart', rules: this.smartPlaylistRules }
                : { title };
              const response = await fetch('/api/playlists', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playlist could not be created.');
              if (this.playlistCreateKind === 'smart' && result.kind !== 'smart') {
                if (result.id) await fetch(`/api/playlists/${encodeURIComponent(result.id)}`, { method: 'DELETE' }).catch(() => {});
                throw new Error('Automatic playlists need the updated YourTube server. Restart the server, or rebuild and restart the Docker image, then try again.');
              }
              this.newPlaylistTitle = '';
              this.showPlaylistCreate = false;
              this.playlistCreateKind = 'manual';
              await this.openPlaylist(result.id);
            } catch (error) { this.error = error.message; }
          },
          async renamePlaylist() {
            if (!this.selectedPlaylist || this.selectedPlaylist.source !== 'local') return;
            const title = window.prompt('Playlist name', this.selectedPlaylist.title)?.trim();
            if (!title || title === this.selectedPlaylist.title) return;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(this.selectedPlaylist.id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playlist could not be renamed.');
              await this.loadPlaylists(this.selectedPlaylist.id);
            } catch (error) { this.error = error.message; }
          },
          async deletePlaylist() {
            if (!this.selectedPlaylist || this.selectedPlaylist.source !== 'local') return;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(this.selectedPlaylist.id)}`, { method: 'DELETE' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playlist could not be deleted.');
              await this.closePlaylist();
              this.actionError = false;
              this.actionNotice = 'Playlist deleted. Its videos were kept.';
            } catch (error) { this.error = error.message; }
          },
          async deletePlaylistFromList(playlist) {
            if (!playlist || playlist.source !== 'local' || ['watch-later', 'daily-mix'].includes(playlist.kind) || this.deletingPlaylistId) return;
            this.deletingPlaylistId = playlist.id;
            this.error = '';
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}`, { method: 'DELETE' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playlist could not be deleted.');
              this.playlists = this.playlists.filter(item => item.id !== playlist.id);
              this.actionError = false;
              this.actionNotice = 'Playlist deleted. Its videos were kept.';
            } catch (error) { this.error = error.message || 'Playlist could not be deleted.'; }
            finally { this.deletingPlaylistId = ''; }
          },
          async removePlaylistItem(video) {
            if (!this.selectedPlaylist || this.selectedPlaylist.source !== 'local') return;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(this.selectedPlaylist.id)}/items/${encodeURIComponent(video.itemId)}`, { method: 'DELETE' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Video could not be removed.');
              await this.loadPlaylists(this.selectedPlaylist.id);
            } catch (error) { this.error = error.message; }
          },
          async movePlaylistItem(index, delta) {
            if (!this.selectedPlaylist || this.selectedPlaylist.source !== 'local') return;
            const items = [...this.selectedPlaylist.items];
            const next = index + delta;
            if (next < 0 || next >= items.length) return;
            [items[index], items[next]] = [items[next], items[index]];
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(this.selectedPlaylist.id)}/reorder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemIds: items.map(video => video.itemId) }) });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playlist order could not be saved.');
              await this.loadPlaylists(this.selectedPlaylist.id);
            } catch (error) { this.error = error.message; }
          },
          homepageVideoItems(videos, groupKey) {
            const playlists = this.homepageMagicAssignments[groupKey] || [];
            const rowSize = this.homepageRowSize('video');
            const visibleCount = this.homeVideoVisibleCount(groupKey, videos.length, playlists.length);
            const slotLimit = (Number(this.homeExpanded[groupKey]) || 3) * rowSize;
            const visibleVideos = videos.slice(0, visibleCount);
            const items = [];
            let nextPlaylist = 0;
            visibleVideos.forEach((video, index) => {
              items.push({ type: 'video', video });
              const playlist = playlists[nextPlaylist];
              if (!playlist) return;
              const threshold = rowSize + nextPlaylist * (rowSize - 1);
              if (index + 1 !== threshold || items.length >= slotLimit) return;
              items.push({ type: 'magic', playlist });
              nextPlaylist += 1;
            });
            return items;
          },
          playMagicPlaylist(playlist) {
            if (!playlist?.id || !playlist.firstVideoId) return;
            const target = new URL(`/watch/${encodeURIComponent(playlist.firstVideoId)}`, location.origin);
            target.searchParams.set('yourtubePlaylist', playlist.id);
            target.searchParams.set('yourtubePlaylistPosition', '0');
            if (playlist.snapshotId) target.searchParams.set('yourtubePlaylistSnapshot', playlist.snapshotId);
            const href = `${target.pathname}${target.search}`;
            window.yourtubeNavigate?.(href) || location.assign(href);
          },
          playlistWatchUrl(videoId, index) {
            const target = new URL(`/watch/${encodeURIComponent(videoId)}`, location.origin);
            if (this.selectedPlaylist) {
              target.searchParams.set('yourtubePlaylist', this.selectedPlaylist.id);
              target.searchParams.set('yourtubePlaylistPosition', String(this.selectedPlaylistItems[index]?.position ?? index));
              if (['smart', 'magic'].includes(this.selectedPlaylist.kind) && this.selectedPlaylist.snapshotId) target.searchParams.set('yourtubePlaylistSnapshot', this.selectedPlaylist.snapshotId);
            }
            return `${target.pathname}${target.search}`;
          },
          playPlaylist(index = 0) {
            const video = this.selectedPlaylist?.items?.[index];
            if (video) window.yourtubeNavigate?.(this.playlistWatchUrl(video.id, index)) || location.assign(this.playlistWatchUrl(video.id, index));
          },
          async playLocallyAvailablePlaylist() {
            const playlist = this.selectedPlaylist;
            if (!playlist?.id || this.playlistPlayLoading) return;
            const localIds = new Set(this.downloadedVideos.map(video => video.id));
            const available = playlist.items?.filter(video => Number(video.downloaded) === 1 || localIds.has(video.id)) || [];
            if (!available.length) return;
            this.playlistPlayLoading = true;
            this.playlistOperationError = '';
            this.playlistOperationPlaylistId = playlist.id;
            const storageKey = `yourtube-playlist-order:${playlist.id}:local`;
            let shuffle = false;
            try { shuffle = localStorage.getItem('yourtube-playlist-shuffle') === 'true'; } catch {}
            const ordered = [...available];
            if (shuffle) {
              for (let index = ordered.length - 1; index > 0; index--) {
                const swap = Math.floor(Math.random() * (index + 1));
                [ordered[index], ordered[swap]] = [ordered[swap], ordered[index]];
              }
            }
            try {
              const response = await fetch('/api/queue', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  playlistId: playlist.id,
                  items: ordered.map(video => ({ videoId: video.id, playlistPosition: Number(video.position) || 0 }))
                })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'Up next could not be replaced with this playlist.');
              const firstQueued = result.items?.[0];
              const first = firstQueued && ordered.find(video => video.id === firstQueued.id);
              if (!firstQueued || !first) throw new Error('No locally playable playlist videos remained. Your previous Up next queue was kept.');
              const actualOrder = (result.items || []).map(item => ordered.find(video => video.id === item.id)?.itemId).filter(value => value !== undefined);
              try {
                if (shuffle) sessionStorage.setItem(storageKey, JSON.stringify(actualOrder));
                else sessionStorage.removeItem(storageKey);
              } catch {}
              window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
              const playlistIndex = playlist.items.findIndex(video => String(video.itemId) === String(first.itemId));
              const target = new URL(`/watch/${encodeURIComponent(first.id)}`, location.origin);
              target.searchParams.set('yourtubePlaylist', playlist.id);
              target.searchParams.set('yourtubePlaylistPosition', String(firstQueued.sourcePlaylistPosition));
              target.searchParams.set('yourtubePlaylistLocal', '1');
              target.searchParams.set('yourtubePlaylistQueue', '1');
              target.searchParams.set('yourtubeQueueItem', String(firstQueued.itemId));
              if (playlist.kind === 'smart' && playlist.snapshotId) target.searchParams.set('yourtubePlaylistSnapshot', playlist.snapshotId);
              if (playlistIndex < 0) target.searchParams.delete('yourtubePlaylistPosition');
              const destination = `${target.pathname}${target.search}`;
              window.yourtubeNavigate?.(destination) || location.assign(destination);
            } catch (error) {
              this.playlistOperationError = error.message || 'Up next could not be replaced with this playlist.';
            } finally { this.playlistPlayLoading = false; }
          },
          async openAddToPlaylist(video) {
            if (video?.kind === 'short') return false;
            this.playlistVideoToAdd = video;
            this.playlistDialogNewTitle = '';
            try {
              const response = await fetch(`/api/playlists?refresh=${Date.now()}`, { cache: 'no-store' });
              const rows = await response.json();
              if (response.ok) this.playlists = Array.isArray(rows) ? rows : [];
              this.playlistDialogSelectedId = this.editablePlaylists[0]?.id || '';
            } catch { this.playlistDialogSelectedId = this.editablePlaylists[0]?.id || ''; }
          },
          closeAddToPlaylist() {
            this.playlistVideoToAdd = null;
            this.playlistDialogNewTitle = '';
          },
          async miniPlayerAction(action, video) {
            if (!video?.id) return false;
            const local = video.downloaded === true || Number(video.downloaded) === 1;
            if (action === 'play' && local) {
              this.openVideoCard(video);
              return true;
            }
            if (!local && (action === 'live' || this.isLiveStreamStub(video))) {
              if (this.networkMode !== 'online') {
                this.actionError = true;
                this.actionNotice = 'Go Online to watch this Live broadcast.';
                return false;
              }
              this.actionNotice = 'Opening Live broadcast…';
              this.openVideoCard(video);
              return true;
            }
            if (!local && this.networkMode !== 'online') {
              this.actionError = true;
              this.actionNotice = 'Go Online to download.';
              return false;
            }
            if (action === 'download') return this.performVideoAction('download', video);
            if (action === 'queue') {
              if (local) return this.performVideoAction('queue', video);
              return this.queueAndDownloadVideo(video);
            }
            return false;
          },
          openPlaylistVideo(video, index) {
            if (!video?.id) return;
            const url = this.playlistWatchUrl(video.id, index);
            window.yourtubeNavigate?.(url) || location.assign(url);
          },
          async queueAndDownloadVideo(video) {
            const added = await this.performVideoAction('queue', video);
            if (!added || this.networkMode !== 'online') return false;
            return this.performVideoAction('download', video);
          },
          isRecommendationVisible(video) {
            if (!video || Number(video.notInterested) === 1 || Number(video.channelBlocked) === 1) return false;
            const channel = normalizeChannelDisplay(video.channel).toLowerCase();
            return !Object.values(this.feedbackSuppressions || {}).some(suppression =>
              suppression.videoId === video.id || (suppression.channel && suppression.channel === channel));
          },
          async performVideoAction(action, video) {
            if (!video?.id || ['share', 'report'].includes(action)) return false;
            if (video.kind === 'short' && ['watch-later', 'playlist'].includes(action)) return false;
            this.actionNotice = '';
            this.actionError = false;
            const feedbackKey = ['not-interested', 'dont-recommend-channel'].includes(action) ? `${action}:${video.id}` : '';
            if (feedbackKey) {
              if (this.feedbackSuppressions[feedbackKey]) return false;
              const channel = action === 'dont-recommend-channel' ? normalizeChannelDisplay(video.channel).toLowerCase() : '';
              this.feedbackSuppressions = { ...this.feedbackSuppressions, [feedbackKey]: { videoId: video.id, channel } };
            }
            try {
              if (action === 'live') return this.miniPlayerAction('live', video);
              if (action === 'playlist') { await this.openAddToPlaylist(video); return true; }
              let response;
              if (action === 'queue') {
                const queueResponse = await fetch(`/api/queue?refresh=${Date.now()}`, { cache: 'no-store' });
                const queued = queueResponse.ok ? await queueResponse.json().catch(() => []) : [];
                if (Array.isArray(queued) && queued.some(item => item.id === video.id)) {
                  this.actionNotice = 'Already in Up next.';
                  window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
                  return true;
                }
                response = await fetch('/api/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
              }
              else if (action === 'watch-later') response = await fetch('/api/playlists/watch-later/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
              else if (action === 'download' && video.sourceProvider === 'torrent' && /^[a-f0-9]{40}$/i.test(String(video.sourceId || ''))) response = await fetch(`/api/torrents/${encodeURIComponent(video.sourceId)}/redownload`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
              else if (action === 'download') response = await fetch(`/api/downloads/${encodeURIComponent(video.id)}?retry=1`, { method: 'POST' });
              else if (action === 'not-interested' || action === 'dont-recommend-channel') response = await fetch('/api/video-feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id, action }) });
              else return;
              const result = await response.json().catch(() => ({}));
              if (action === 'download' && result.code === 'live_stream') {
                this.actionNotice = 'Opening Live broadcast…';
                this.openVideoCard(video);
                return true;
              }
              if (!response.ok) throw new Error(result.error || 'That action could not be completed.');
              if (action === 'queue') {
                this.actionNotice = 'Added to Up next.';
                window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
              }
              if (action === 'watch-later') {
                this.actionNotice = 'Saved to Watch later.';
                if (this.currentView === 'playlists' && this.selectedPlaylistId === 'watch-later') await this.loadPlaylists('watch-later');
              }
              if (action === 'download' && video.sourceProvider === 'torrent') this.actionNotice = result.queuedEpisodes ? `Torrent episode queued${result.queuedEpisodes > 1 ? ` · ${result.queuedEpisodes} episodes` : ''}.` : result.message || 'Torrent media is already available locally.';
              else if (action === 'download') this.actionNotice = result.status === 'ready' ? 'Ready to play locally.' : 'Download queued.';
              if (action === 'not-interested') this.actionNotice = 'Hidden from recommendations.';
              if (action === 'dont-recommend-channel') this.actionNotice = `Hiding ${result.channel || video.channel} from recommendations.`;
              if (action === 'dont-recommend-channel') {
                this.feedbackSuppressions = { ...this.feedbackSuppressions, [feedbackKey]: {
                  videoId: video.id, channel: normalizeChannelDisplay(result.channel || video.channel).toLowerCase()
                } };
              }
              // Keep the suppression until the page is reloaded so older in-flight
              // feed responses cannot reinsert the just-hidden recommendation.
              if (feedbackKey) void this.refresh();
              else if (action === 'download') await this.refresh();
              return true;
            } catch (error) {
              if (feedbackKey) {
                const remaining = { ...this.feedbackSuppressions };
                delete remaining[feedbackKey];
                this.feedbackSuppressions = remaining;
              }
              this.actionError = true;
              this.actionNotice = error.message || 'That action could not be completed.';
              return false;
            }
          },
          async addToSelectedPlaylist() {
            if (!this.playlistVideoToAdd || !this.playlistDialogSelectedId || this.playlistSaving) return;
            this.playlistSaving = true;
            try {
              const response = await fetch(`/api/playlists/${encodeURIComponent(this.playlistDialogSelectedId)}/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: this.playlistVideoToAdd.id }) });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Video could not be added.');
              const selectedId = this.selectedPlaylistId;
              const savedTitle = this.playlists.find(item => item.id === this.playlistDialogSelectedId)?.title || 'playlist';
              this.closeAddToPlaylist();
              await this.loadPlaylists(selectedId);
              this.actionError = false;
              this.actionNotice = `Added to ${savedTitle}.`;
            } catch (error) { this.actionError = true; this.actionNotice = error.message || 'Video could not be added to that playlist.'; }
            finally { this.playlistSaving = false; }
          },
          async createPlaylistAndAdd() {
            if (!this.playlistVideoToAdd || !this.playlistDialogNewTitle.trim() || this.playlistSaving) return;
            this.playlistSaving = true;
            try {
              const createResponse = await fetch('/api/playlists', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: this.playlistDialogNewTitle.trim() }) });
              const playlist = await createResponse.json();
              if (!createResponse.ok) throw new Error(playlist.error || 'Playlist could not be created.');
              const addResponse = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: this.playlistVideoToAdd.id }) });
              const added = await addResponse.json();
              if (!addResponse.ok) throw new Error(added.error || 'Video could not be added.');
              const selectedId = this.selectedPlaylistId;
              this.closeAddToPlaylist();
              await this.loadPlaylists(selectedId);
              this.actionError = false;
              this.actionNotice = `Added to ${playlist.title}.`;
            } catch (error) { this.actionError = true; this.actionNotice = error.message || 'Playlist could not be created.'; }
            finally { this.playlistSaving = false; }
          },
          saveDownloadSortOrder() {
            try { localStorage.setItem('yourtube-downloaded-sort', this.downloadSortOrder); } catch {}
            this.downloadedVisibleRows = 3;
          },
          publishedTimestamp(video) {
            const direct = Date.parse(video?.publishedAt || '');
            if (Number.isFinite(direct)) return direct;
            const age = String(video?.publishedAge || '').trim().toLowerCase();
            const reference = Date.parse(video?.sourceCapturedAt || video?.acquiredAt || video?.seenAt || '');
            if (!Number.isFinite(reference)) return null;
            if (/^just now$/.test(age)) return reference;
            const match = age.match(/^(\d+)\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hr|hour(?:s)?|d|day(?:s)?|w|week(?:s)?|mo|month(?:s)?|y|year(?:s)?)\s+ago$/i);
            if (!match) return null;
            const amount = Number(match[1]);
            const unit = match[2].toLowerCase();
            const factors = unit.startsWith('s') ? 1_000
              : unit.startsWith('m') && !unit.startsWith('mo') ? 60_000
                : unit.startsWith('h') ? 3_600_000
                  : unit.startsWith('d') ? 86_400_000
                    : unit.startsWith('w') ? 604_800_000
                      : unit.startsWith('mo') ? 2_629_746_000 : 31_556_952_000;
            return reference - amount * factors;
          },
          buildDownloadedGroups(mode) {
            const groups = new Map();
            const unattributedItems = [];
            const acquisitionTime = video => Date.parse(video.acquiredAt || video.seenAt || '') || 0;
            const showUnwatchedOnly = this.downloadedGroupUnwatchedOnly(mode);
            const usableChannelName = video => {
              const name = String(video.channel || '').replace(/\s+/g, ' ').trim();
              return /^(?:youtube|channel unavailable|channel details syncing|unknown channel|unavailable)$/i.test(name) ? '' : name;
            };
            const add = (key, title, video, extra = {}) => {
              let group = groups.get(key);
              if (!group) {
                group = { key, title, items: [], avatar: '', channelKey: '', channelUrl: '', unattributed: false, ...extra };
                groups.set(key, group);
              }
              group.items.push(video);
              if (!group.avatar && video.avatar) group.avatar = video.avatar;
              if (!group.channelKey && video.channelKey) group.channelKey = video.channelKey;
              if (!group.channelUrl && video.channelUrl) group.channelUrl = video.channelUrl;
            };
            for (const video of this.downloadedVideosSourceFiltered) {
              if (showUnwatchedOnly && Number(video.viewCount) > 0) continue;
              if (mode === 'channel') {
                const name = usableChannelName(video);
                if (!name) { unattributedItems.push(video); continue; }
                const identity = String(video.channelKey || video.channelUrl || name.toLocaleLowerCase()).trim().toLocaleLowerCase();
                add(`channel:${identity}`, name, video);
                continue;
              }
              const labels = [...new Map([...(Array.isArray(video.topics) ? video.topics : []), video.topic || '']
                .map(value => String(value || '').replace(/\s+/g, ' ').trim())
                .filter(value => Boolean(value) && !/^(?:all|watched|recently uploaded)$/i.test(value))
                .map(value => [value.toLocaleLowerCase(), value])).values()];
              if (!labels.length) { unattributedItems.push(video); continue; }
              for (const label of labels) add(`topic:${label.toLocaleLowerCase()}`, label, video);
            }
            const byViews = (a, b) => {
              const aViews = Math.max(0, Number(a.viewCount) || 0);
              const bViews = Math.max(0, Number(b.viewCount) || 0);
              if ((aViews === 0) !== (bViews === 0)) return aViews === 0 ? -1 : 1;
              return bViews - aViews || acquisitionTime(b) - acquisitionTime(a) || String(a.id).localeCompare(String(b.id));
            };
            const sortMode = this.downloadedGroupSort(mode);
            const localFirst = (a, b) => Number(b.downloaded) - Number(a.downloaded);
            const byRecent = (a, b) => acquisitionTime(b) - acquisitionTime(a) || byViews(a, b);
            const byPublicLikes = (a, b) => (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0) || byViews(a, b);
            const byLocallyLiked = (a, b) => (Number(b.liked) || 0) - (Number(a.liked) || 0) || byViews(a, b);
            const fileSize = video => Math.max(0, Number(video.fileSizeBytes) || 0);
            const byFileSize = (a, b) => fileSize(b) - fileSize(a) || byRecent(a, b);
            const byPublishedNewest = (a, b) => {
              const left = this.publishedTimestamp(a);
              const right = this.publishedTimestamp(b);
              if (left === null || right === null) return left === right ? byRecent(a, b) : left === null ? 1 : -1;
              return right - left || byRecent(a, b);
            };
            const byPublishedOldest = (a, b) => {
              const left = this.publishedTimestamp(a);
              const right = this.publishedTimestamp(b);
              if (left === null || right === null) return left === right ? byRecent(a, b) : left === null ? 1 : -1;
              return left - right || byRecent(a, b);
            };
            const result = [...groups.values()].map(group => {
              const selectedItemSort = sortMode === 'biggestFileSize' ? byFileSize : sortMode === 'publishedNewest' ? byPublishedNewest : sortMode === 'publishedOldest' ? byPublishedOldest : sortMode === 'mostLiked' ? byPublicLikes : sortMode === 'mostLikedByYou' ? byLocallyLiked : sortMode === 'recent' || sortMode === 'mostAvailable' ? byRecent : byViews;
              group.items.sort((a, b) => localFirst(a, b) || selectedItemSort(a, b));
              const shorts = group.items.filter(video => video.kind === 'short').length;
              const videos = group.items.length - shorts;
              group.kindSummary = shorts && videos ? `${videos} videos · ${shorts} Shorts` : shorts ? `${shorts} Shorts` : `${videos} videos`;
              group.localAvailableCount = group.items.filter(video => Number(video.downloaded) === 1).length;
              group.previouslyDownloadedCount = group.items.length - group.localAvailableCount;
              group.latestAcquiredAt = group.items.reduce((latest, video) => Math.max(latest, acquisitionTime(video)), 0);
              group.totalViews = group.items.reduce((total, video) => total + Math.max(0, Number(video.viewCount) || 0), 0);
              group.totalLikes = group.items.reduce((total, video) => total + Math.max(0, Number(video.likeCount) || 0), 0);
              group.likedCount = group.items.reduce((total, video) => total + (Number(video.liked) === 1 || video.liked === true ? 1 : 0), 0);
              group.totalBytes = group.items.reduce((total, video) => total + fileSize(video), 0);
              const publicationTimes = group.items.map(video => this.publishedTimestamp(video)).filter(value => value !== null);
              group.latestPublishedAt = publicationTimes.length ? publicationTimes.reduce((latest, value) => Math.max(latest, value), -Infinity) : null;
              group.earliestPublishedAt = publicationTimes.length ? publicationTimes.reduce((earliest, value) => Math.min(earliest, value), Infinity) : null;
              return group;
            }).sort((a, b) => {
              const hasLocalDifference = Number(b.localAvailableCount > 0) - Number(a.localAvailableCount > 0);
              if (hasLocalDifference) return hasLocalDifference;
              if (sortMode === 'biggestFileSize') return b.totalBytes - a.totalBytes || b.items.length - a.items.length || b.latestAcquiredAt - a.latestAcquiredAt || a.title.localeCompare(b.title);
              if (sortMode === 'publishedNewest') return a.latestPublishedAt === null || b.latestPublishedAt === null ? a.latestPublishedAt === b.latestPublishedAt ? b.items.length - a.items.length || a.title.localeCompare(b.title) : a.latestPublishedAt === null ? 1 : -1 : b.latestPublishedAt - a.latestPublishedAt || a.title.localeCompare(b.title);
              if (sortMode === 'publishedOldest') return a.earliestPublishedAt === null || b.earliestPublishedAt === null ? a.earliestPublishedAt === b.earliestPublishedAt ? b.items.length - a.items.length || a.title.localeCompare(b.title) : a.earliestPublishedAt === null ? 1 : -1 : a.earliestPublishedAt - b.earliestPublishedAt || a.title.localeCompare(b.title);
              if (sortMode === 'mostAvailable') return b.localAvailableCount - a.localAvailableCount || b.totalViews - a.totalViews || b.latestAcquiredAt - a.latestAcquiredAt || a.title.localeCompare(b.title);
              if (sortMode === 'mostLiked') return b.totalLikes - a.totalLikes || b.totalViews - a.totalViews || b.latestAcquiredAt - a.latestAcquiredAt || a.title.localeCompare(b.title);
              if (sortMode === 'mostLikedByYou') return b.likedCount - a.likedCount || b.totalViews - a.totalViews || b.latestAcquiredAt - a.latestAcquiredAt || a.title.localeCompare(b.title);
              if (sortMode === 'recent') return b.latestAcquiredAt - a.latestAcquiredAt || b.items.length - a.items.length || a.title.localeCompare(b.title);
              return b.totalViews - a.totalViews || b.items.length - a.items.length || b.latestAcquiredAt - a.latestAcquiredAt || a.title.localeCompare(b.title);
            });
            if (unattributedItems.length) {
              const selectedItemSort = sortMode === 'biggestFileSize' ? byFileSize : sortMode === 'publishedNewest' ? byPublishedNewest : sortMode === 'publishedOldest' ? byPublishedOldest : byViews;
              unattributedItems.sort((a, b) => localFirst(a, b) || selectedItemSort(a, b));
              const shorts = unattributedItems.filter(video => video.kind === 'short').length;
              const videos = unattributedItems.length - shorts;
              result.push({
                key: `${mode}:unattributed`,
                title: mode === 'channel' ? 'Channel details missing' : 'Uncategorized',
                subtitle: mode === 'channel' ? 'Author information still needs capture' : 'No reliable topic signal was found in saved metadata',
                items: unattributedItems,
                avatar: '',
                unattributed: true,
                localAvailableCount: unattributedItems.filter(video => Number(video.downloaded) === 1).length,
                previouslyDownloadedCount: unattributedItems.filter(video => Number(video.downloaded) !== 1 && Number(video.previouslyDownloaded) === 1).length,
                totalBytes: unattributedItems.reduce((total, video) => total + fileSize(video), 0),
                kindSummary: shorts && videos ? `${videos} videos · ${shorts} Shorts` : shorts ? `${shorts} Shorts` : `${videos} videos`
              });
            }
            return result;
          },
          downloadedGroupVisibleCount(key, total) {
            const stateKey = `downloads:${key}`;
            const rows = Math.max(3, Number(this.homeExpanded[stateKey]) || 3);
            return Math.min(total, rows * this.homepageRowSize('video'));
          },
          downloadedGroupHasMore(key, total) {
            return total > this.downloadedGroupVisibleCount(key, total);
          },
          showMoreDownloadedGroup(key) {
            const stateKey = `downloads:${key}`;
            const rows = Math.max(3, Number(this.homeExpanded[stateKey]) || 3);
            this.homeExpanded = { ...this.homeExpanded, [stateKey]: rows + 3 };
          },
          downloadedGroupSort(mode) {
            const key = `downloads:sort:${mode}`;
            const allowed = ['mostViewed', 'mostAvailable', 'mostLiked', 'mostLikedByYou', 'recent', 'publishedNewest', 'publishedOldest', 'biggestFileSize'];
            if (allowed.includes(this.homeExpanded[key])) return this.homeExpanded[key];
            try {
              const saved = JSON.parse(localStorage.getItem('yourtube-downloaded-group-sorts') || '{}');
              if (allowed.includes(saved?.[mode])) return saved[mode];
            } catch {}
            return 'mostViewed';
          },
          setDownloadedGroupSort(order) {
            if (!['mostViewed', 'mostAvailable', 'mostLiked', 'mostLikedByYou', 'recent', 'publishedNewest', 'publishedOldest', 'biggestFileSize'].includes(order)) return;
            const mode = this.downloadedKindFilter;
            const key = `downloads:sort:${mode}`;
            this.homeExpanded = { ...this.homeExpanded, [key]: order };
            try {
              const saved = JSON.parse(localStorage.getItem('yourtube-downloaded-group-sorts') || '{}');
              localStorage.setItem('yourtube-downloaded-group-sorts', JSON.stringify({ ...saved, [mode]: order }));
            } catch {}
            if (order === 'biggestFileSize' && this.currentView === 'downloaded' && ['channel', 'topic'].includes(mode)) void this.refresh();
          },
          downloadedGroupUnwatchedOnly(mode) {
            const key = `downloads:unwatched:${mode}`;
            if (typeof this.homeExpanded[key] === 'boolean') return this.homeExpanded[key];
            try {
              const saved = JSON.parse(localStorage.getItem('yourtube-downloaded-group-unwatched') || '{}');
              return Boolean(saved?.[mode]);
            } catch { return false; }
          },
          toggleDownloadedGroupUnwatchedOnly(mode) {
            if (!['channel', 'topic'].includes(mode)) return;
            const enabled = !this.downloadedGroupUnwatchedOnly(mode);
            const key = `downloads:unwatched:${mode}`;
            this.homeExpanded = { ...this.homeExpanded, [key]: enabled };
            try {
              const saved = JSON.parse(localStorage.getItem('yourtube-downloaded-group-unwatched') || '{}');
              localStorage.setItem('yourtube-downloaded-group-unwatched', JSON.stringify({ ...saved, [mode]: enabled }));
            } catch {}
          },
          setDownloadedKindFilter(kind) {
            if (!['all', 'videos', 'shorts', 'channel', 'topic'].includes(kind)) return;
            this.downloadedKindFilter = kind;
            this.downloadedVisibleRows = 3;
            if (kind !== 'videos' && ['durationAscending', 'durationDescending'].includes(this.downloadSortOrder)) {
              this.downloadSortOrder = 'newest';
              this.saveDownloadSortOrder();
            }
            try { localStorage.setItem('yourtube-downloaded-kind-filter', kind); } catch {}
            if (this.currentView === 'downloaded' && ['channel', 'topic'].includes(kind) && this.downloadedGroupSort(kind) === 'biggestFileSize') void this.refresh();
          },
          setDownloadedSourceFilter(source) {
            if (!['all', 'youtube', 'x', 'yahoo', 'torrent'].includes(source)) return;
            this.downloadedSourceFilter = source;
            this.downloadedVisibleRows = 3;
            try { localStorage.setItem('yourtube-downloaded-source-filter', source); } catch {}
          },
          consumeNotice(key) {
            const message = this[key];
            if (!message) return;
            try {
              const stored = JSON.parse(sessionStorage.getItem('yourtube-notice-history-v1') || '[]');
              const history = Array.isArray(stored) ? stored : [];
              history.push({ key, message: String(message), consumedAt: new Date().toISOString() });
              sessionStorage.setItem('yourtube-notice-history-v1', JSON.stringify(history.slice(-40)));
            } catch {}
            if (key === 'networkNotice') this.dismissedNetworkNotice = String(message);
            this[key] = '';
          },
          async pollModeStatus() {
            if (document.hidden || this.networkModeUpdating || modeStatusPollInFlight) return;
            modeStatusPollInFlight = true;
            try { await this.refreshMode(false, true); }
            finally { modeStatusPollInFlight = false; }
          },
          async refreshMode(background = false, modeOnly = false) {
            const modeController = new AbortController();
            const modeTimeout = setTimeout(() => modeController.abort(), 3000);
            try {
              const response = await fetch(new URL(`/api/mode?refresh=${Date.now()}`, window.location.origin), { cache: 'no-store', signal: modeController.signal });
              if (background && this.backgroundTrafficPaused) return;
              if (!response.ok) throw new Error('Local server unavailable');
              const state = await response.json();
              if (modeOnly && this.networkModeUpdating) return;
              if (background && this.backgroundTrafficPaused) return;
              const serverWasDown = this.serverReachable === false;
              this.serverReachable = true;
              this.serverFailureCount = 0;
              window.yourtubeBackgroundTraffic?.markConnection(true);
              if (serverWasDown) {
                void this.refreshMediaStorageStatus(false);
                if (this.currentView === 'home' && !this.homeInitialLoaded) void this.refresh();
              }
              const previousMode = this.networkMode;
              this.networkMode = state.mode;
              if (previousMode !== state.mode) this.dismissedNetworkNotice = '';
              this.applyNetworkNotice(state);
              this.offlinePreparation = state.preparation || this.offlinePreparation;
              if (typeof state.skipCommentAvatars === 'boolean') this.skipCommentAvatars = state.skipCommentAvatars;
              if (state.mode === this.modeTransitionTarget) this.modeTransitionTarget = '';
              if (['online', 'offline', 'preparing'].includes(state.mode) && previousMode !== state.mode) window.postMessage({ type: 'yourtube:mode-change', mode: state.mode }, location.origin);
              if (state.mode === 'online' && previousMode !== 'online' && this.currentView === 'playlists' && this.selectedPlaylist?.source === 'youtube' && !this.selectedPlaylist.isComplete) {
                this.requestPlaylistCapture(this.selectedPlaylistId, true);
              }
              if (this.query.trim().length >= 2 && previousMode !== state.mode) this.beginSearch(this.query.trim());
            } catch {
              if (background && this.backgroundTrafficPaused) return;
              this.serverFailureCount = (Number(this.serverFailureCount) || 0) + 1;
              const reachable = await window.yourtubeBackgroundTraffic?.checkConnection();
              if (typeof reachable === 'boolean') this.serverReachable = reachable;
              return;
            } finally { clearTimeout(modeTimeout); }
            if (modeOnly || (background && this.backgroundTrafficPaused)) return;
            // The shared polling lane must always be released, including when
            // the server accepts a connection but never finishes its response.
            const autoDeleteController = new AbortController();
            const autoDeleteTimeout = setTimeout(() => autoDeleteController.abort(), 3000);
            try {
              const response = await fetch(new URL(`/api/auto-delete?refresh=${Date.now()}`, window.location.origin), { cache: 'no-store', signal: autoDeleteController.signal });
              if (response.ok) {
                const state = await response.json();
                if (background && this.backgroundTrafficPaused) return;
                this.autoDeleteEnabled = Boolean(state.enabled);
                this.autoDeleteUpdatedAt = state.updatedAt || '';
                if (!this.autoDeleteEnabled && this.downloadSortOrder === 'autodeletion') {
                  this.downloadSortOrder = 'newest';
                  this.saveDownloadSortOrder();
                }
              }
            } catch {} finally { clearTimeout(autoDeleteTimeout); }
          },
          async toggleAutoDelete() {
            if (this.autoDeleteUpdating) return;
            this.autoDeleteUpdating = true;
            const enabled = !this.autoDeleteEnabled;
            try {
              const response = await fetch(new URL('/api/auto-delete', window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled, expectedUpdatedAt: this.autoDeleteUpdatedAt }) });
              const state = await response.json();
              if (typeof state.enabled === 'boolean') { this.autoDeleteEnabled = state.enabled; this.autoDeleteUpdatedAt = state.updatedAt || this.autoDeleteUpdatedAt; }
              if (!response.ok) throw new Error(state.error || 'Could not change auto-delete setting.');
              this.autoDeleteEnabled = state.enabled;
              this.autoDeleteUpdatedAt = state.updatedAt || '';
              if (!state.enabled && this.downloadSortOrder === 'autodeletion') {
                this.downloadSortOrder = 'newest';
                this.saveDownloadSortOrder();
              }
              await this.refresh();
            } catch (error) { this.error = error.message; }
            finally { this.autoDeleteUpdating = false; }
          },
          async toggleCommentAvatarSkip() {
            if (this.skipCommentAvatarUpdating) return;
            this.skipCommentAvatarUpdating = true;
            const skip = !this.skipCommentAvatars;
            try {
              const response = await fetch('/api/offline-preparation/comment-avatars', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skip }) });
              const state = await response.json();
              if (!response.ok) throw new Error(state.error || 'Could not update the comment-avatar setting.');
              this.skipCommentAvatars = Boolean(state.skipCommentAvatars);
              this.offlinePreparation = state.preparation || this.offlinePreparation;
              this.actionError = false;
              this.actionNotice = skip ? 'Stage 6 will be skipped; commenter avatars stay online-only.' : 'Stage 6 is included in preparation.';
            } catch (error) {
              this.actionError = true;
              this.actionNotice = error.message || 'Could not update the comment-avatar setting.';
            } finally { this.skipCommentAvatarUpdating = false; }
          },
          async retryBackgroundItem(item) {
            const action = item?.retryAction;
            if (!action || this.networkMode !== 'online' || !this.serverReachable) return;
            if (this.backgroundRetryBlocked(item)) {
              this.actionError = true;
              this.actionNotice = `YouTube sign-in cooldown is active. Retry ${this.mediaRetryCooldownText()}.`;
              return;
            }
            const key = `${action.type}:${action.id}`;
            if (this.backgroundRetrying[key]) return;
            this.backgroundRetrying[key] = true;
            try {
              let result;
              if (action.type === 'media') {
                const response = await fetch(`/api/downloads/${encodeURIComponent(action.id)}?retry=1`, { method: 'POST' });
                result = await response.json();
                if (response.status === 429 && result.retryAt) this.stats = { ...this.stats, youtubeCooldownUntil: result.retryAt };
                if (!response.ok) throw new Error(result.error || 'Download could not be retried.');
              } else {
                const response = await fetch('/api/background-queue/retry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action) });
                result = await response.json();
                if (!response.ok) throw new Error(result.error || 'Background job could not be retried.');
                if (result.extensionMessage) window.postMessage(result.extensionMessage, location.origin);
              }
              this.actionError = false;
              this.actionNotice = result.message || 'Retry queued.';
              await this.refreshBackgroundQueue();
            } catch (error) {
              this.actionError = true;
              this.actionNotice = error.message || 'Background job could not be retried.';
            } finally { this.backgroundRetrying[key] = false; }
          },
          backgroundRetryKey(action) { return action ? `${action.type}:${action.id}` : ''; },
          mediaRetryCooldownActive() { return Date.parse(this.stats.youtubeCooldownUntil || '') > Date.now(); },
          mediaRetryCooldownText() {
            const until = Date.parse(this.stats.youtubeCooldownUntil || '');
            const seconds = Number.isFinite(until) ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0;
            return seconds >= 60 ? `in ${Math.floor(seconds / 60)}m ${seconds % 60}s` : `in ${seconds}s`;
          },
          backgroundRetryBlocked(item) { return item?.retryAction?.type === 'media' && this.mediaRetryCooldownActive(); },
          backgroundRetryTitle(item) {
            if (this.backgroundRetryBlocked(item)) return `YouTube asked for sign-in. Retry ${this.mediaRetryCooldownText()}, when the cooldown ends.`;
            if (this.networkMode !== 'online') return 'Go Online to retry this item.';
            if (this.backgroundRetrying[this.backgroundRetryKey(item?.retryAction)]) return 'Retrying this item…';
            return 'Click to retry this item.';
          },
          async switchOnlineAndPlay(video, options = {}) {
            const videoId = String(video?.id || '');
            const playPath = options.shorts
              ? `/shorts/${encodeURIComponent(videoId)}?yourtubeShortsSelection=direct`
              : `/watch/${encodeURIComponent(videoId)}`;
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || this.networkModeUpdating) return;
            if (this.networkMode === 'online') {
              window.yourtubeNavigate?.(playPath) || location.assign(playPath);
              return;
            }
            this.networkModeUpdating = true;
            this.modeTransitionTarget = 'online';
            this.networkNotice = '';
            this.actionNotice = 'Going Online to download and play…';
            this.actionError = false;
            try {
              const response = await fetch(new URL('/api/mode', window.location.origin), {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ mode: 'online' })
              });
              const state = await response.json();
              if (state.mode) this.networkMode = state.mode;
              this.offlinePreparation = state.preparation || this.offlinePreparation;
              this.applyNetworkNotice(state);
              if (!response.ok || state.mode !== 'online') throw new Error(state.error || 'YourTube could not return Online. Check your internet connection and try again.');
              this.searchSource = 'youtube';
              window.postMessage({ type: 'yourtube:mode-change', mode: 'online' }, location.origin);
              window.yourtubeNavigate?.(playPath) || location.assign(playPath);
            } catch (error) {
              this.modeTransitionTarget = '';
              this.actionNotice = error.message || 'YourTube could not switch Online.';
              this.actionError = true;
            } finally {
              this.networkModeUpdating = false;
              if (this.modeTransitionTarget === 'online') this.modeTransitionTarget = '';
            }
          },
          async toggleNetworkMode() {
            if (this.networkModeUpdating) return;
            this.networkModeUpdating = true;
            const mode = this.networkMode === 'offline' || this.offlineTransitionActive ? 'online' : 'offline';
            this.modeTransitionTarget = mode;
            try {
              const response = await fetch(new URL('/api/mode', window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
              const state = await response.json();
              if (state.mode) this.networkMode = state.mode;
              this.applyNetworkNotice(state);
              if (!response.ok && response.status !== 202) throw new Error(state.error || 'Could not change mode.');
              this.networkMode = state.mode;
              this.offlinePreparation = state.preparation || this.offlinePreparation;
              if (['online', 'offline', 'preparing'].includes(state.mode)) {
                window.postMessage({ type: 'yourtube:mode-change', mode: state.mode }, location.origin);
                if (state.mode === mode) this.modeTransitionTarget = '';
              }
              await this.refresh(true);
              if (this.query.trim().length >= 2) this.beginSearch(this.query.trim());
            } catch (error) { this.modeTransitionTarget = ''; this.error = error.message; this.networkNotice ||= error.message; }
            finally { this.networkModeUpdating = false; if (mode === 'online') this.modeTransitionTarget = ''; }
          },
          async goOfflineImmediately() {
            if (this.networkModeUpdating) return;
            this.networkModeUpdating = true;
            this.modeTransitionTarget = 'offline';
            try {
              const response = await fetch(new URL('/api/mode', window.location.origin), {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ mode: 'offline', immediate: true })
              });
              const state = await response.json();
              if (state.mode) this.networkMode = state.mode;
              this.offlinePreparation = state.preparation || this.offlinePreparation;
              this.applyNetworkNotice(state);
              if (!response.ok) throw new Error(state.error || 'Could not switch Offline immediately.');
              this.networkMode = 'offline';
              window.postMessage({ type: 'yourtube:mode-change', mode: 'offline' }, location.origin);
              await this.refresh(true);
              if (this.query.trim().length >= 2) this.beginSearch(this.query.trim());
            } catch (error) {
              this.modeTransitionTarget = '';
              this.error = error.message;
              this.networkNotice ||= error.message;
            } finally {
              this.networkModeUpdating = false;
              this.modeTransitionTarget = '';
            }
          },
          toggleBackgroundTraffic() {
            window.yourtubeBackgroundTraffic?.setPaused(!this.backgroundTrafficPaused);
          },
          onSharedLocalStatus(event) {
            const { kind, value } = event.detail || {};
            if (kind === 'connection' && !this.backgroundTrafficPaused && typeof value?.reachable === 'boolean' && value.reachable !== this.serverReachable) {
              void this.refreshMode();
            }
            if (kind === 'media-storage' && value?.storage) {
              this.stats = { ...this.stats, mediaFolder: { ...this.stats.mediaFolder, ...value } };
              this.syncBackgroundTrafficPolling();
            }
          },
          onBackgroundTrafficChange(event) {
            this.backgroundTrafficPaused = Boolean(event.detail?.paused);
            this.syncBackgroundTrafficPolling();
          },
          onPageResume() {
            if (!document.hidden) void this.pollModeStatus();
            if (this.backgroundTrafficPaused || document.visibilityState === 'hidden'
              || document.querySelector('.yourtube-player-route:not([hidden])')) return;
            if (this.searchSessionId && !this.searchSessionComplete) {
              clearTimeout(this.searchLivePollTimer);
              this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(this.searchRequestToken), 900);
              if (this.activeSearchSource === 'youtube' && this.networkMode === 'online' && !this.searchSessionAcknowledged) {
                clearTimeout(this.searchCollectionTimer);
                this.searchCollectionTimer = setTimeout(() => this.startSearchCollection(this.searchRequestToken, { background: true }), 1400);
              }
            }
          },
          cancelBackgroundPoll(id) {
            window.yourtubeBackgroundTraffic?.cancel(id);
          },
          syncBackgroundTrafficPolling() {
            const traffic = window.yourtubeBackgroundTraffic;
            if (!traffic?.schedule) return;
            const shellActive = () => !document.querySelector('.yourtube-player-route:not([hidden])');
            const shellEnabled = () => shellActive() && !this.backgroundTrafficPaused;
            this.refreshTimer = traffic.schedule('index:refresh', () => this.refresh(false, true), {
              key: 'index-refresh', intervalMs: 12_000, cooldownMs: 10_000, enabled: shellEnabled,
              initialDelayMs: 6500, resumeDelayMs: 2200
            });
            traffic.schedule('index:media-storage-status', () => this.refreshMediaStorageStatus(), {
              key: 'media-storage-status', intervalMs: 3000, cooldownMs: 2500,
              enabled: () => !this.backgroundTrafficPaused && (
                ['searching', 'unavailable', 'detected', 'waiting', 'scanning', 'copying', 'finalizing'].includes(this.stats.mediaFolder?.storage?.state)
                || this.stats.mediaFolder?.configuredSeparately && this.stats.mediaFolder?.externalVolumeAvailable
              ),
              initialDelayMs: 1200, resumeDelayMs: 1000
            });
            this.backgroundQueueTimer = traffic.schedule('index:background-queue', () => this.refreshBackgroundQueue(), {
              key: 'background-queue', intervalMs: 5000, cooldownMs: 4500,
              enabled: () => shellEnabled() && this.currentView === 'status' && this.backgroundQueueExpanded,
              initialDelayMs: 2500, resumeDelayMs: 1300
            });
            this.channelPollTimer = traffic.schedule('index:channel-capture', () => {
              if (['opening', 'queued', 'collecting'].includes(this.channelCaptureStatus)) {
                return this.pollChannelCapture(this.channelCaptureId, this.channelLoadToken);
              }
            }, {
              key: `channel-capture:${this.channelCaptureId || 'current'}`, intervalMs: 1600, cooldownMs: 1300,
              enabled: () => shellEnabled() && this.currentView === 'channel' && Boolean(this.channelCaptureId)
                && ['opening', 'queued', 'collecting'].includes(this.channelCaptureStatus),
              initialDelayMs: 900, resumeDelayMs: 1100
            });
            this.playlistPollTimer = traffic.schedule('index:playlist-capture', () => {
              if (this.selectedPlaylistId && !this.selectedPlaylist?.isComplete) {
                return this.refreshSelectedPlaylist(this.selectedPlaylistId, this.playlistLoadToken);
              }
            }, {
              key: `playlist-capture:${this.selectedPlaylistId || 'current'}`, intervalMs: 2500, cooldownMs: 2200,
              enabled: () => shellEnabled() && this.currentView === 'playlists' && Boolean(this.selectedPlaylistId)
                && !this.selectedPlaylist?.isComplete,
              initialDelayMs: 1300, resumeDelayMs: 1200
            });
            if (this.backgroundTrafficPaused) {
              clearTimeout(this.searchPollTimer);
              clearTimeout(this.searchLivePollTimer);
              clearTimeout(this.searchCollectionTimer);
              this.searchPollTimer = this.searchLivePollTimer = null;
              return;
            }
            if (this.searchSessionId && !this.searchSessionComplete) {
              clearTimeout(this.searchLivePollTimer);
              this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(this.searchRequestToken), 900);
              if (this.activeSearchSource === 'youtube' && this.networkMode === 'online') {
                clearTimeout(this.searchCollectionTimer);
                this.searchCollectionTimer = setTimeout(() => this.startSearchCollection(this.searchRequestToken, { background: true }), 1400);
              }
            }
          },
          async refresh(shuffle = false, background = false) {
            if (background && this.backgroundTrafficPaused) return;
            if (this.refreshing) return;
            this.refreshing = true;
            try {
              const options = { cache: 'no-store' };
              if (this.currentView === 'home') {
                for (const provider of ['x', 'yahoo']) void this.loadExternalHomeFeed(provider, { background });
                const feedResponse = await fetch(`/api/videos?paged=1&limit=24&offset=0&refresh=${Date.now()}`, options);
                if (!feedResponse.ok) throw new Error('Home feed refresh failed');
                const feedPage = await feedResponse.json();
                if (background && this.backgroundTrafficPaused) return;
                const incomingVideos = Array.isArray(feedPage?.videos) ? feedPage.videos : [];
                if (shuffle || this.homeVideosOffset === 0) {
                  this.homeVideosLoadToken += 1;
                  this.homeVideosLoadingMore = false;
                  this.videos = incomingVideos;
                  this.homeVideosOffset = Number(feedPage?.nextOffset) || incomingVideos.length;
                  this.homeVideosHasMore = feedPage?.hasMore === true;
                } else {
                  const firstPageIds = new Set(incomingVideos.map(video => video.id));
                  this.videos = [...incomingVideos, ...this.videos.filter(video => !firstPageIds.has(video.id))];
                  // A refresh of page one cannot tell us whether the last page
                  // already loaded by the reader has more results.
                  const firstPageOffset = Number(feedPage?.nextOffset) || incomingVideos.length;
                  if (this.homeVideosOffset <= firstPageOffset) this.homeVideosHasMore = feedPage?.hasMore === true;
                }
                this.homeVideosLoadError = '';
                this.homeInitialLoaded = true;
              }
              const downloadQuery = new URLSearchParams({ refresh: String(Date.now()) });
              const magicRefreshNow = Date.now();
              const magicPlaylistRefreshDue = this.currentView === 'home'
                && (shuffle || magicRefreshNow - this.magicPlaylistRefreshAttemptedAt >= 30_000);
              if (magicPlaylistRefreshDue) this.magicPlaylistRefreshAttemptedAt = magicRefreshNow;
              const magicQuery = new URLSearchParams({
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
                local: this.networkMode === 'online' ? '0' : '1'
              });
              if (this.currentView === 'downloaded' && ['channel', 'topic'].includes(this.downloadedKindFilter) && this.downloadedGroupSort(this.downloadedKindFilter) === 'biggestFileSize') {
                downloadQuery.set('includeFileStats', '1');
              }
              let priorityDownloadLoaded = false;
              if (this.currentView === 'downloaded') {
                this.downloadedLoading = this.downloadedVideos.length === 0;
                const response = await fetch(`/api/downloads?${downloadQuery}`, options);
                if (!response.ok) throw new Error('Downloaded library refresh failed');
                this.downloadedVideos = await response.json();
                this.downloadedLoading = false;
                priorityDownloadLoaded = true;
              }
              const [subscriptionResponse, downloadResponse, statsResponse, playlistResponse, homepageLayoutResponse, homepageCategoriesResponse, magicPlaylistResponse] = await Promise.all([
                fetch(`/api/subscriptions?refresh=${Date.now()}`, options),
                priorityDownloadLoaded ? Promise.resolve(null) : fetch(`/api/downloads?${downloadQuery}`, options),
                fetch(`/api/stats?refresh=${Date.now()}`, options),
                fetch(`/api/playlists?refresh=${Date.now()}`, options).catch(() => null),
                fetch(`/api/homepage-layout?refresh=${Date.now()}`, options).catch(() => null),
                fetch(`/api/homepage-categories?refresh=${Date.now()}`, options).catch(() => null),
                magicPlaylistRefreshDue ? fetch(`/api/magic-playlists?${magicQuery}`, options).catch(() => null) : Promise.resolve(null)
              ]);
              if (background && this.backgroundTrafficPaused) return;
              if (!subscriptionResponse.ok || (!priorityDownloadLoaded && !downloadResponse.ok) || !statsResponse.ok) throw new Error('Feed refresh failed');
              if (homepageLayoutResponse?.ok) {
                const layout = await homepageLayoutResponse.json().catch(() => null);
                if (layout && Array.isArray(layout.sections)) this.homepageLayout = this.orderHomepageLayout(layout, shuffle);
              }
              if (homepageCategoriesResponse?.ok) {
                const categories = await homepageCategoriesResponse.json().catch(() => null);
                if (Array.isArray(categories)) {
                  this.homepageCategories = categories;
                  if (this.xHomepageTopic) {
                    const topic = categories.find(category => category.provider === 'x' && category.key === this.xHomepageTopic);
                    if (!topic) this.selectXHomepageTopic('');
                    else if (this.xHomepageTopicFeed.loadedAt !== (topic.lastCapturedAt || '')) void this.loadXHomepageTopic();
                  }
                  if (this.activeChip !== 'all') {
                    const activeCategory = categories.find(category => category.key === this.activeChip);
                    if (!activeCategory && this.activeChip === 'live') void this.loadHomepageCategory(true);
                    else if (!activeCategory) this.activeChip = 'all';
                    else if (!this.homepageCategoryLoading && this.homepageCategoryLoadedAt !== (activeCategory.lastCapturedAt || '')) void this.loadHomepageCategory(true);
                  }
                }
              }
              if (magicPlaylistResponse?.ok) {
                const magicPlaylists = await magicPlaylistResponse.json().catch(() => null);
                if (Array.isArray(magicPlaylists)) {
                  const signature = JSON.stringify(magicPlaylists);
                  if (signature !== this.magicPlaylistSignature) {
                    this.magicPlaylistSignature = signature;
                    this.magicPlaylistCards = magicPlaylists;
                  }
                }
              }
              this.subscriptions = await subscriptionResponse.json();
              if (downloadResponse?.ok) this.downloadedVideos = await downloadResponse.json();
              const nextStats = await statsResponse.json();
              this.stats = { ...nextStats, dismissedStorageNoticeId: this.stats.dismissedStorageNoticeId || '' };
              this.syncBackgroundTrafficPolling();
              if (this.currentView === 'history') void this.ensureHistoryLoaded();
              if (playlistResponse?.ok) {
                const playlistRows = await playlistResponse.json().catch(() => null);
                if (Array.isArray(playlistRows)) this.playlists = playlistRows;
              }
              this.error = '';
              if (this.currentView === 'liked' && Date.now() - this.likedLoadedAt > 15000) void this.loadLikedVideos();
              if (this.currentView === 'kept' && Date.now() - this.keptLoadedAt > 15000) void this.loadKeptVideos();
            } catch (error) {
              if (this.currentView === 'home' && !this.homeInitialLoaded && (!background || !this.backgroundTrafficPaused)) {
                this.homeVideosLoadError = error.message || 'Home feed could not be loaded.';
              }
              if ((!background || !this.backgroundTrafficPaused) && !(error instanceof TypeError) && this.serverReachable) {
                this.error = error.message || 'The library could not be refreshed.';
              }
            }
            finally {
              this.refreshing = false;
              this.downloadedLoading = false;
            }
          },
          async blockXHomepageTopic(topic) {
            const stateKey = 'x-trend-block:' + topic.key;
            if (this.backgroundRetrying[stateKey]) return;
            this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: true };
            try {
              const response = await fetch('/api/x-trend-blacklist', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ topicKey: topic.key, blocked: true })
              });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Could not block this X trend.');
              try { localStorage.setItem('yourtube-x-trend-change', JSON.stringify({ key: topic.key, at: Date.now() })); } catch {}
              this.homepageCategories = this.homepageCategories.filter(item => item.key !== topic.key);
              if (this.xHomepageTopic === topic.key) this.selectXHomepageTopic('');
              this.actionError = false;
              this.actionNotice = `Blocked X trend · ${topic.title}`;
            } catch (error) {
              this.actionError = true;
              this.actionNotice = error.message || 'Could not block this X trend.';
            } finally { this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: false }; }
          },
          selectXHomepageTopic(key) {
            if (key === this.xHomepageTopic) return;
            this.xHomepageTopic = key;
            this.xHomepageTopicFeed = { videos: [], offset: 0, hasMore: false, loading: false, error: '', token: 0, loadedAt: '' };
            this.homeExpanded = { ...this.homeExpanded, 'external-x': 3 };
            if (key) void this.loadXHomepageTopic();
          },
          async loadXHomepageTopic({ append = false } = {}) {
            const key = this.xHomepageTopic;
            const feed = this.xHomepageTopicFeed;
            if (!key || feed.loading || (append && !feed.hasMore)) return;
            const topic = this.xHomepageTopics.find(item => item.key === key);
            if (!topic) return;
            const token = ++feed.token;
            const offset = append ? feed.offset : 0;
            feed.loading = true;
            feed.error = '';
            try {
              const response = await fetch(`/api/homepage-categories/${encodeURIComponent(key)}/videos?limit=24&offset=${offset}`, { cache: 'no-store' });
              const page = await response.json();
              if (!response.ok) throw new Error(page.error || 'X topic videos could not be loaded.');
              if (this.xHomepageTopic !== key || this.xHomepageTopicFeed !== feed || token !== feed.token) return;
              const incoming = Array.isArray(page.videos) ? page.videos : [];
              const ids = new Set(feed.videos.map(video => video.id));
              feed.videos = append ? [...feed.videos, ...incoming.filter(video => !ids.has(video.id))] : incoming;
              feed.offset = Number(page.offset || 0) + Number(page.limit || 24);
              feed.hasMore = page.hasMore === true;
              feed.loadedAt = topic.lastCapturedAt || '';
            } catch (error) {
              if (this.xHomepageTopicFeed === feed) feed.error = error.message || 'X topic videos could not be loaded.';
            } finally {
              if (this.xHomepageTopicFeed === feed && token === feed.token) feed.loading = false;
            }
          },
          async loadExternalHomeFeed(provider, { append = false, background = false } = {}) {
            const feed = this.externalHomeFeeds[provider];
            if (!feed || feed.loading || (background && this.backgroundTrafficPaused) || (append && !feed.hasMore)) return;
            const token = ++feed.token;
            const offset = append ? feed.offset : 0;
            feed.loading = true;
            feed.error = '';
            try {
              const params = new URLSearchParams({ provider, paged: '1', limit: '24', offset: String(offset) });
              const response = await fetch(`/api/videos?${params}`, { cache: 'no-store' });
              const page = await response.json();
              if (!response.ok) throw new Error(page.error || 'Source stubs could not be loaded.');
              if (token !== feed.token || (background && this.backgroundTrafficPaused)) return;
              const incoming = Array.isArray(page.videos) ? page.videos : [];
              const ids = new Set(incoming.map(video => video.id));
              feed.videos = append ? [...feed.videos, ...incoming.filter(video => !feed.videos.some(item => item.id === video.id))]
                : [...incoming, ...(feed.offset > 24 ? feed.videos.filter(video => !ids.has(video.id)) : [])];
              const nextOffset = Number(page.nextOffset) || 0;
              // Refreshing the first page must retain the cursor and completion
              // state of pages the reader has already loaded.
              const hadExtraPages = !append && feed.offset > nextOffset;
              feed.offset = hadExtraPages ? feed.offset : Math.max(nextOffset, append ? offset : 0);
              if (!hadExtraPages) feed.hasMore = page.hasMore === true;
            } catch (error) {
              if (token === feed.token) feed.error = error.message || 'Source stubs could not be loaded.';
            } finally {
              if (token === feed.token) feed.loading = false;
            }
          },
          async showMoreExternalHomeFeed(group) {
            const key = `external-${group.key}`;
            if (group.loading) return;
            if (group.key === 'x' && this.xHomepageTopic) {
              if (group.error) {
                await this.loadXHomepageTopic({ append: group.hasMore });
                if (this.xHomepageTopicFeed.error) return;
              }
              if (this.xHomepageTopicFeed.hasMore && group.videos.length < this.homeNextTarget(key)) {
                await this.loadXHomepageTopic({ append: true });
                if (this.xHomepageTopicFeed.error) return;
              }
              this.toggleHomeMore(key);
              return;
            }
            if (group.error) {
              await this.loadExternalHomeFeed(group.key, { append: group.hasMore });
              return;
            }
            if (group.videos.length < this.homeNextTarget(key) && group.hasMore) {
              await this.loadExternalHomeFeed(group.key, { append: true });
              if (this.externalHomeFeeds[group.key].error) return;
            }
            this.toggleHomeMore(key);
          },
          async showMoreForYou() {
            if (this.homeVideosLoadingMore) return;
            if (this.homeVideosLoadError) {
              await this.loadMoreHomeVideos();
              if (this.homeVideosLoadError) return;
            } else if (this.homeVideosHasMore && this.forYouVideos.length < this.homeNextTarget('for-you')) {
              await this.loadMoreHomeVideos();
              if (this.homeVideosLoadError) return;
            }
            this.toggleHomeMore('for-you');
          },
          async loadMoreHomeVideos() {
            if (this.homeVideosLoadingMore || !this.homeVideosHasMore || this.currentView !== 'home' || this.activeChip !== 'all') return;
            const token = this.homeVideosLoadToken;
            const offset = this.homeVideosOffset;
            this.homeVideosLoadingMore = true;
            this.homeVideosLoadError = '';
            try {
              const response = await fetch(`/api/videos?paged=1&limit=24&offset=${offset}&refresh=${Date.now()}`, { cache: 'no-store' });
              const page = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(page.error || 'More videos could not be loaded.');
              if (token !== this.homeVideosLoadToken) return;
              const nextVideos = Array.isArray(page.videos) ? page.videos : [];
              const existingIds = new Set(this.videos.map(video => video.id));
              this.videos = [...this.videos, ...nextVideos.filter(video => video?.id && !existingIds.has(video.id) && existingIds.add(video.id))];
              this.homeVideosOffset = Number(page.nextOffset) || offset + nextVideos.length;
              this.homeVideosHasMore = page.hasMore === true;
            } catch (error) {
              if (token === this.homeVideosLoadToken) this.homeVideosLoadError = error.message || 'More videos could not be loaded.';
            } finally {
              if (token === this.homeVideosLoadToken) this.homeVideosLoadingMore = false;
            }
          },
          async refreshMediaStorageStatus(background = true) {
            if (background && this.backgroundTrafficPaused) return;
            try {
              const response = await fetch(`/api/media-folder/status?refresh=${Date.now()}`, { cache: 'no-store' });
              if (!response.ok) return;
              const folder = await response.json();
              if (background && this.backgroundTrafficPaused) return;
              window.yourtubeBackgroundTraffic?.publishLocalStatus('media-storage', {
                storage: folder.storage, configuredSeparately: folder.configuredSeparately,
                externalVolumeUnavailable: folder.externalVolumeUnavailable,
                externalVolumeAvailable: folder.externalVolumeAvailable
              });
              this.stats = { ...this.stats, mediaFolder: folder };
              this.syncBackgroundTrafficPolling();
            } catch {}
          },
          async moveMediaStorage(destination) {
            if (!['external', 'local'].includes(destination) || this.downloadedStorageDistribution.moveBusy) return;
            this.storageMoveSubmitting = true;
            this.actionNotice = '';
            try {
              const response = await fetch('/api/media-storage/move', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ destination })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'Could not start the library move.');
              this.actionError = false;
              this.actionNotice = `Moving your library to ${destination === 'external' ? 'the external drive' : 'this computer'}. YourTube will verify each file before removing its source.`;
              if (this.stats.mediaFolder) {
                this.stats.mediaFolder = { ...this.stats.mediaFolder, requestedStorageDestination: destination, storage: result.storage || this.stats.mediaFolder.storage };
              }
              this.syncBackgroundTrafficPolling();
              void this.refreshMediaStorageStatus();
              void this.refresh();
            } catch (error) {
              this.actionError = true;
              this.actionNotice = error.message || 'Could not start the library move.';
            } finally {
              this.storageMoveSubmitting = false;
            }
          },
          async loadReconciliation() {
            const token = ++this.reconciliationRequestToken;
            this.reconciliationLoading = true;
            this.reconciliationError = '';
            try {
              const response = await fetch('/api/media-storage/reconcile', { cache: 'no-store' });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'Storage reconciliation could not be loaded.');
              if (token === this.reconciliationRequestToken) this.reconciliationSummary = result;
            } catch (error) {
              if (token === this.reconciliationRequestToken) this.reconciliationError = error.message || 'Storage reconciliation could not be loaded.';
            } finally {
              if (token === this.reconciliationRequestToken) this.reconciliationLoading = false;
            }
          },
          async loadReconciliationItem(id) {
            if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) {
              this.reconciliationError = 'That reconciliation item has an invalid ID.';
              this.reconciliationItem = null;
              return;
            }
            const token = ++this.reconciliationRequestToken;
            this.reconciliationLoading = true;
            this.reconciliationError = '';
            try {
              const response = await fetch(`/api/media-storage/reconcile/${encodeURIComponent(id)}`, { cache: 'no-store' });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'This reconciliation item could not be loaded.');
              if (token === this.reconciliationRequestToken) {
                this.reconciliationItem = result.conflict;
                this.reconciliationHistory = Array.isArray(result.history) ? result.history : [];
                this.reconciliationSummary.externalVolumeAvailable = Boolean(result.externalVolumeAvailable);
              }
            } catch (error) {
              if (token === this.reconciliationRequestToken) {
                this.reconciliationError = error.message || 'This reconciliation item could not be loaded.';
                this.reconciliationItem = null;
              }
            } finally {
              if (token === this.reconciliationRequestToken) this.reconciliationLoading = false;
            }
          },
          openReconciliationItem(id) {
            if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return;
            this.reconciliationConflictId = id;
            this.currentView = 'reconcile';
            if (window.yourtubeNavigate) window.yourtubeNavigate(`/reconcile/${encodeURIComponent(id)}`);
            else {
              window.history.pushState({}, '', `/reconcile/${encodeURIComponent(id)}`);
              void this.loadReconciliationItem(id);
            }
          },
          returnToReconciliationList() {
            this.reconciliationConflictId = '';
            this.reconciliationItem = null;
            if (window.yourtubeNavigate) window.yourtubeNavigate('/reconcile');
            else {
              window.history.pushState({}, '', '/reconcile');
              void this.loadReconciliation();
            }
          },
          async resolveStorageConflict(id, decision) {
            if (!['source', 'destination', 'both'].includes(decision) || !id || this.reconciliationSavingId) return;
            this.reconciliationSavingId = id;
            this.reconciliationError = '';
            try {
              const response = await fetch(`/api/media-storage/reconcile/${encodeURIComponent(id)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) {
                if (result.refreshed && this.reconciliationConflictId) await this.loadReconciliationItem(this.reconciliationConflictId);
                throw new Error(result.error || 'The storage conflict could not be resolved.');
              }
              this.actionError = false;
              this.actionNotice = decision === 'both' ? 'Both verified copies were kept.' : `Kept the ${decision === 'source' ? 'source' : 'destination'} copy and reconciled the other path.`;
              await this.loadReconciliation();
              if (this.reconciliationConflictId) await this.loadReconciliationItem(this.reconciliationConflictId);
              void this.refresh();
            } catch (error) {
              this.reconciliationError = error.message || 'The storage conflict could not be resolved.';
            } finally {
              this.reconciliationSavingId = '';
            }
          },
          async resolveAllStorageConflicts(decision) {
            if (!['source', 'destination', 'both'].includes(decision) || this.reconciliationBulkBusy || !this.reconciliationSummary.pendingCount) return;
            this.reconciliationBulkBusy = true;
            this.reconciliationBulkResult = '';
            this.reconciliationError = '';
            try {
              const response = await fetch('/api/media-storage/reconcile/bulk', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ decision })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'The bulk reconciliation could not be completed.');
              const summary = [decision === 'both'
                ? `${this.formatCount(result.appliedCount || 0)} pairs preserved`
                : `${this.formatCount(result.appliedCount || 0)} ${decision} versions applied`];
              if (result.staleCount) summary.push(`${this.formatCount(result.staleCount)} changed during review`);
              if (result.failedCount) summary.push(`${this.formatCount(result.failedCount)} need attention`);
              if (result.skippedCount) summary.push(`${this.formatCount(result.skippedCount)} already handled`);
              this.reconciliationBulkResult = summary.join(' · ');
              this.actionError = Boolean(result.failedCount || result.staleCount);
              this.actionNotice = this.reconciliationBulkResult;
              await this.loadReconciliation();
              void this.refresh();
            } catch (error) {
              this.reconciliationError = error.message || 'The bulk reconciliation could not be completed.';
            } finally {
              this.reconciliationBulkBusy = false;
            }
          },
          dismissMediaStorageNotice() {
            const notice = this.mediaStorageNotice;
            if (!notice?.dismissible || !notice.id) return;
            this.stats.dismissedStorageNoticeId = notice.id;
            try { localStorage.setItem('yourtube-media-storage-dismissed-v1', notice.id); } catch {}
          },
          toggleBackgroundQueue() {
            this.backgroundQueueExpanded = !this.backgroundQueueExpanded;
            this.cancelBackgroundPoll('index:background-queue');
            this.backgroundQueueTimer = null;
            if (!this.backgroundQueueExpanded) return;
            this.refreshBackgroundQueue();
            this.syncBackgroundTrafficPolling();
          },
          async refreshBackgroundQueue() {
            if (this.backgroundQueueLoading || !this.backgroundQueueExpanded || this.currentView !== 'status') return;
            this.backgroundQueueLoading = true;
            try {
              const response = await fetch(`/api/background-queue?refresh=${Date.now()}`, { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Could not read the background queue.');
              this.backgroundQueue = result;
              this.backgroundQueueError = '';
            } catch (error) {
              this.backgroundQueueError = error.message || 'Could not read the background queue.';
            } finally {
              this.backgroundQueueLoading = false;
            }
          },
          queueTimestamp(timestamp) {
            const value = Date.parse(timestamp || '');
            return Number.isFinite(value) ? new Date(value).toLocaleString() : 'not scheduled';
          },
          async deleteAndDismissVideos(videos, groupKey = '') {
            const ids = [...new Set((videos || []).map(video => String(video.id || '')).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)))];
            const key = 'dismiss-group:' + groupKey;
            if (!ids.length || this.backgroundRetrying[key]) return;
            this.backgroundRetrying = { ...this.backgroundRetrying, [key]: true };
            try {
              const response = await fetch('/api/downloads/delete-and-dismiss', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoIds: ids })
              });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Could not delete and dismiss media.');
              const skipped = (result.results || []).filter(item => item.outcome !== 'dismissed');
              this.actionError = skipped.length > 0;
              this.actionNotice = `${result.dismissed} dismissed${skipped.length ? ` · ${skipped.length} need attention: ${skipped[0].reason}` : ' · automatic downloads stopped'}.`;
              await this.refresh();
            } catch (error) {
              this.actionError = true;
              this.actionNotice = error.message || 'Could not delete and dismiss media.';
            } finally { this.backgroundRetrying = { ...this.backgroundRetrying, [key]: false }; }
          },
          async deleteDownloadedGroup(group) {
            const stateKey = `download-group-delete:${group?.key || ''}`;
            if (!group?.items?.length || this.backgroundRetrying[stateKey]) return;
            const videoIds = [...new Set(group.items.filter(video => Number(video.downloaded) === 1).map(video => String(video.id || '')).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)))];
            if (!videoIds.length) return;
            this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: true };
            try {
              const response = await fetch('/api/downloads/delete-group', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoIds })
              });
              if (!response.ok) return;
              await this.refresh();
            } catch (error) {
              console.warn('Could not delete this downloaded group:', error);
            } finally {
              this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: false };
            }
          },
          async playDownloadedGroup(group) {
            const stateKey = `download-group-play:${group?.key || ''}`;
            if (!group?.items?.length || this.backgroundRetrying[stateKey]) return;
            const items = group.items.filter(video => video.kind !== 'short' && (video.downloaded === true || Number(video.downloaded) === 1));
            if (!items.length) return;
            this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: true };
            try {
              const response = await fetch('/api/downloads/play-group', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ groupKey: group.key, title: group.title, items: items.map(video => ({ videoId: video.id })) })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok || !result.items?.length) {
                console.warn('Could not start this downloaded group:', result.error || response.statusText);
                return;
              }
              const firstQueued = result.items[0];
              const firstVideo = items.find(video => video.id === firstQueued.id);
              if (!firstVideo) return;
              this.primeLocalPlayback(firstVideo);
              const target = new URL(`/watch/${encodeURIComponent(firstQueued.id)}`, location.origin);
              target.searchParams.set('yourtubePlaylist', result.playlistId);
              target.searchParams.set('yourtubePlaylistPosition', '0');
              target.searchParams.set('yourtubePlaylistLocal', '1');
              target.searchParams.set('yourtubePlaylistQueue', '1');
              target.searchParams.set('yourtubeQueueItem', String(firstQueued.queueItemId));
              window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
              const destination = `${target.pathname}${target.search}`;
              window.yourtubeNavigate?.(destination) || location.assign(destination);
            } catch (error) {
              console.warn('Could not start this downloaded group:', error);
            } finally {
              this.backgroundRetrying = { ...this.backgroundRetrying, [stateKey]: false };
            }
          },
          async deleteDownloadedVideo(video) {
            try {
              const response = await fetch(`/api/downloads/${encodeURIComponent(video.id)}`, { method: 'DELETE' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Local media could not be deleted.');
              this.error = '';
              await this.refresh();
              this.actionError = false;
              this.actionNotice = 'Local media deleted. The video entry was kept.';
            } catch (error) {
              this.error = error.message || 'Local media could not be deleted.';
            }
          },
          async postponeDownloadedVideo(video) {
            try {
              const response = await fetch(`/api/downloads/${encodeURIComponent(video.id)}/postpone`, { method: 'POST' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Could not postpone deletion.');
              this.error = '';
              await this.refresh();
            } catch (error) {
              this.error = error.message || 'Could not postpone deletion.';
            }
          },
          normalizeChannelKey(input) {
            let value = String(input || '').trim().replace(/^\/+|\/+$/g, '');
            try { if (/^https?:\/\//i.test(value)) value = new URL(value).pathname.replace(/^\/+|\/+$/g, ''); } catch { return ''; }
            const parts = value.split('/').map(part => { try { return decodeURIComponent(part); } catch { return part; } });
            value = parts[0]?.startsWith('@') ? parts[0] : parts.length > 1 && ['channel', 'user', 'c'].includes(parts[0]) ? `${parts[0]}/${parts[1]}` : value;
            return /^(?:@[\p{L}\p{N}._-]{3,100}|channel\/UC[A-Za-z0-9_-]{20,32}|(?:user|c)\/[\p{L}\p{N}._-]{1,100})$/u.test(value) ? value : '';
          },
          channelPagePath(key, tab = 'videos') {
            const normalized = this.normalizeChannelKey(key);
            const path = normalized.startsWith('@') ? `@${encodeURIComponent(normalized.slice(1))}` : normalized.split('/').map(encodeURIComponent).join('/');
            return `/channel/${path}/${encodeURIComponent(tab)}`;
          },
          channelCaptureFor(tab) { return this.channelCaptures.find(item => item.tab === tab) || null; },
          channelCaptureLabel(tab) {
            const capture = this.channelCaptureFor(tab);
            if (capture?.phase === 'retrying') return 'Retrying';
            if (capture?.status === 'collecting') return `Loading ${Number(capture.videoCount) || 0}`;
            if (capture?.status === 'complete') return `Ready ${Number(capture.videoCount) || 0}`;
            return ({ opening: 'Opening', queued: 'Queued', paused: 'Paused', stale: 'Stalled', error: 'Error' })[capture?.status] || '';
          },
          openChannel(key) {
            const normalized = this.normalizeChannelKey(key);
            if (!normalized) return;
            this.currentView = 'channel';
            this.channelKey = normalized;
            this.channelTab = 'videos';
            history.pushState({}, '', this.channelPagePath(normalized, 'videos'));
            this.startChannelCapture(normalized, 'videos');
          },
          async startChannelCapture(key, tab = 'videos') {
            key = this.normalizeChannelKey(key);
            if (!key) return;
            this.cancelBackgroundPoll('index:channel-capture');
            clearTimeout(this.channelOpenTimeout);
            const token = ++this.channelLoadToken;
            this.channelKey = key;
            this.channelTab = tab;
            this.channelCaptureId = '';
            this.channelCaptureStatus = '';
            this.channelCaptureError = '';
            this.channelCaptures = [];
            this.channelLoading = true;
            try {
              const cachedResponse = await fetch(`/api/channels/${encodeURIComponent(key)}?tab=${encodeURIComponent(tab)}&refresh=${Date.now()}`, { cache: 'no-store' });
              if (!cachedResponse.ok) throw new Error('Could not load saved channel data.');
              const cached = await cachedResponse.json();
              if (token !== this.channelLoadToken) return;
              this.channelData = cached.channel;
              this.channelVideos = Array.isArray(cached.videos) ? cached.videos : [];
              this.channelCaptures = Array.isArray(cached.captures) ? cached.captures : [];
            } catch (error) {
              if (token !== this.channelLoadToken) return;
              this.channelCaptureError = error.message || 'Could not load saved channel data.';
              this.channelLoading = false;
              return;
            }
            if (this.networkMode !== 'online') {
              this.channelCaptureStatus = 'offline';
              this.channelLoading = false;
              return;
            }
            try {
              const captureOrder = [tab, ...this.channelTabs.map(item => item.key).filter(key => key !== tab)];
              const requested = captureOrder.map(section => ({ captureId: crypto.randomUUID(), tab: section }));
              const response = await fetch('/api/channel-captures/batch', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ channelKey: key, captures: requested })
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'Could not queue channel sections.');
              if (token !== this.channelLoadToken) return;
              this.channelCaptures = Array.isArray(result.captures) ? result.captures : [];
              const current = this.channelCaptures.find(item => item.tab === tab);
              this.channelCaptureId = current?.captureId || '';
              this.channelCaptureStatus = current?.status || 'opening';
              window.postMessage({ type: 'yourtube:collect-channel-batch', channelKey: key, captures: this.channelCaptures.map(item => ({ captureId: item.captureId, tab: item.tab })) }, location.origin);
              this.channelOpenTimeout = setTimeout(() => {
                if (token === this.channelLoadToken && ['opening', 'queued'].includes(this.channelCaptureStatus)) {
                  this.channelCaptureError = 'The extension has not acknowledged the channel capture yet. Check that it is installed and enabled.';
                  this.channelCaptureStatus = 'error';
                  this.channelLoading = false;
                }
              }, 30000);
              this.syncBackgroundTrafficPolling();
              await this.pollChannelCapture(this.channelCaptureId, token);
            } catch (error) {
              if (token !== this.channelLoadToken) return;
              this.channelCaptureError = error.message || 'Channel capture could not be started.';
              this.channelCaptureStatus = 'error';
              this.channelLoading = false;
            }
          },
          async loadChannelSection(tab) {
            if (!this.channelKey || !this.channelTabs.some(item => item.key === tab)) return;
            this.cancelBackgroundPoll('index:channel-capture');
            clearTimeout(this.channelOpenTimeout);
            const token = ++this.channelLoadToken;
            this.channelTab = tab;
            this.channelCaptureId = '';
            this.channelCaptureError = '';
            this.channelLoading = true;
            this.channelVideos = [];
            try {
              await this.fetchChannelSection(tab, token);
              if (token !== this.channelLoadToken) return;
              if (this.networkMode === 'online' && this.channelCaptures.length === 6) {
                window.postMessage({ type: 'yourtube:collect-channel-batch', channelKey: this.channelKey, captures: this.channelCaptures.map(item => ({ captureId: item.captureId, tab: item.tab })) }, location.origin);
              }
              if (this.channelCaptures.some(item => ['opening', 'queued', 'collecting'].includes(item.status))) {
                this.syncBackgroundTrafficPolling();
              }
            } catch (error) {
              if (token !== this.channelLoadToken) return;
              this.channelCaptureError = error.message || 'Could not load saved channel data.';
              this.channelLoading = false;
            }
          },
          async fetchChannelSection(tab, token) {
            const response = await fetch(`/api/channels/${encodeURIComponent(this.channelKey)}?tab=${encodeURIComponent(tab)}&captureId=${encodeURIComponent(this.channelCaptureId)}&refresh=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) throw new Error('Could not load saved channel data.');
            const result = await response.json();
            if (token !== this.channelLoadToken) return;
            if (result.channel) this.channelData = result.channel;
            if (Array.isArray(result.videos)) this.channelVideos = result.videos;
            if (Array.isArray(result.captures)) this.channelCaptures = result.captures;
            if (result.capture) {
              this.channelCaptureId = result.capture.captureId;
              this.channelCaptureStatus = result.capture.status;
              if (result.capture.status === 'error' && result.capture.message) this.channelCaptureError = result.capture.message;
            } else {
              const selected = this.channelCaptures.find(item => item.tab === tab);
              this.channelCaptureId = selected?.captureId || '';
              this.channelCaptureStatus = selected?.status || '';
            }
            this.channelLoading = ['opening', 'queued', 'collecting'].includes(this.channelCaptureStatus);
            if (this.channelCaptureStatus === 'collecting') clearTimeout(this.channelOpenTimeout);
          },
          async pollChannelCapture(captureId, token = this.channelLoadToken) {
            if (this.backgroundTrafficPaused || token !== this.channelLoadToken) return;
            try {
              await this.fetchChannelSection(this.channelTab, token);
              if (token !== this.channelLoadToken) return;
              const inProgress = this.channelCaptures.some(item => ['opening', 'queued', 'collecting'].includes(item.status));
              if (!inProgress) {
                this.cancelBackgroundPoll('index:channel-capture');
                clearTimeout(this.channelOpenTimeout);
              }
            } catch {}
          },
          onChannelExtensionMessage(event) {
            if (event.source !== window || event.origin !== location.origin) return;
            const message = event.data;
            if (message?.type === 'yourtube:channel-batch-opened') {
              if (message.result?.ok) {
                clearTimeout(this.channelOpenTimeout);
                this.pollChannelCapture(this.channelCaptureId, this.channelLoadToken);
              } else {
                this.channelCaptureError = message.result?.error || 'The extension could not queue channel sections.';
                this.channelCaptureStatus = 'error';
                this.channelLoading = false;
              }
              return;
            }
            if (message?.type !== 'yourtube:channel-opened' || message.captureId !== this.channelCaptureId || message.result?.ok) return;
            this.channelCaptureError = message.result?.error || 'The extension could not open this channel.';
            this.channelCaptureStatus = 'error';
            this.channelLoading = false;
          },
          async openChannelTab(tab) {
            if (!this.channelKey || !this.channelTabs.some(item => item.key === tab)) return;
            this.currentView = 'channel';
            window.history.pushState({}, '', this.channelPagePath(this.channelKey, tab));
            await this.loadChannelSection(tab);
          },
          onAppPopState(event) {
            const reconciliationRoute = location.pathname.match(/^\/reconcile(?:\/([0-9a-f-]{36}))?\/?$/i);
            if (reconciliationRoute) {
              this.currentView = 'reconcile';
              this.reconciliationConflictId = reconciliationRoute[1] || '';
              if (this.reconciliationConflictId) void this.loadReconciliationItem(this.reconciliationConflictId);
              else void this.loadReconciliation();
              this.syncBackgroundTrafficPolling();
              return;
            }
            const route = location.pathname.match(/^\/channel\/([^/]+)(?:\/(home|videos|shorts|streams|playlists|community))?\/?$/);
            if (route) {
              let key = '';
              try { key = decodeURIComponent(route[1]); } catch {}
              if (key) {
                this.currentView = 'channel';
                this.startChannelCapture(key, route[2] || 'videos');
                return;
              }
            }
            const view = new URLSearchParams(location.search).get('view');
            if (view === 'shorts') {
              this.currentView = 'home';
              void this.openShortsFeed({ replace: true });
              this.syncBackgroundTrafficPolling();
              return;
            }
            if (view === 'live') {
              this.currentView = 'home';
              this.activeChip = 'live';
              void this.loadHomepageCategory(true);
              this.syncBackgroundTrafficPolling();
              return;
            }
            if (this.activeChip === 'live') this.activeChip = 'all';
            this.currentView = ['downloaded', 'history', 'liked', 'kept', 'playlists', 'status', 'search'].includes(view) ? view : 'home';
            if (this.currentView === 'history') void this.ensureHistoryLoaded();
            if (this.currentView === 'liked') void this.loadLikedVideos();
            if (this.currentView === 'kept') void this.loadKeptVideos();
            const searchQuery = new URLSearchParams(location.search).get('q')?.trim() || '';
            if (this.currentView === 'search' && searchQuery.length >= 2 && searchQuery !== this.searchTerm) {
              this.query = searchQuery;
              this.onSearchInput();
            }
            if (this.currentView === 'playlists') this.loadPlaylists(new URLSearchParams(location.search).get('playlist') || '');
            else {
              this.cancelBackgroundPoll('index:playlist-capture');
              clearTimeout(this.playlistCaptureTimeout);
              this.playlistPollTimer = null;
            }
            this.syncBackgroundTrafficPolling();
          },
          setCurrentView(view) {
            if (view === 'reconcile') {
              this.currentView = 'reconcile';
              this.reconciliationConflictId = '';
              this.reconciliationItem = null;
              if (window.yourtubeNavigate) window.yourtubeNavigate('/reconcile');
              else {
                window.history.pushState({}, '', '/reconcile');
                void this.loadReconciliation();
              }
              this.syncBackgroundTrafficPolling();
              return;
            }
            if (view === 'live') { this.openLiveFeed(); this.syncBackgroundTrafficPolling(); return; }
            if (view === 'shorts') {
              this.cancelBackgroundPoll('index:playlist-capture');
              clearTimeout(this.playlistCaptureTimeout);
              this.playlistPollTimer = null;
              void this.openShortsFeed({ replace: true });
              this.syncBackgroundTrafficPolling();
              return;
            }
            if (view !== 'playlists') {
              this.cancelBackgroundPoll('index:playlist-capture');
              clearTimeout(this.playlistCaptureTimeout);
              this.playlistPollTimer = null;
            }
            this.currentView = view;
            const searchParams = new URLSearchParams({ view });
            if (view === 'search' && this.searchTerm) searchParams.set('q', this.searchTerm);
            const target = view === 'home' ? '/' : `/?${searchParams}`;
            if (location.pathname !== '/' && window.yourtubeNavigate) {
              window.yourtubeNavigate(target);
            }
            else window.history.replaceState({}, '', target);
            if (view === 'history') void this.ensureHistoryLoaded();
            if (view === 'liked') void this.loadLikedVideos();
            if (view === 'kept') void this.loadKeptVideos();
            if (view === 'playlists') {
              this.selectedPlaylistId = '';
              this.selectedPlaylist = null;
              this.playlistCaptureStatus = '';
              this.playlistCaptureError = '';
              this.playlistCaptureRequestId = '';
              this.playlistCaptureRequestedId = '';
              this.loadPlaylists();
            }
            this.syncBackgroundTrafficPolling();
          },
          navigateHomeCinema() {
            const destination = '/home-cinema';
            window.yourtubeNavigate?.(destination) || location.assign(destination);
          },
          openSidebarItem(item) {
            if (item === 'History') this.setCurrentView('history');
            if (item === 'Liked videos') this.setCurrentView('liked');
            if (item === 'Kept videos') this.setCurrentView('kept');
            if (item === 'Playlists') this.setCurrentView('playlists');
            if (item === 'Daily Mix') this.openDailyMix();
            if (item === 'Watch later') this.openPlaylist('watch-later');
          },
          async ensureHistoryLoaded() {
            void this.loadHistorySummary();
            if (this.historyPage.loading || Date.now() - this.historyPage.loadedAt < 30000) return;
            await this.loadHistoryPage(true);
          },
          async loadHistoryPage(reset = false) {
            const page = this.historyPage;
            if (page.loading || (!reset && !page.hasMore)) return false;
            page.loading = true;
            page.error = '';
            try {
              const params = new URLSearchParams({ paged: '1', limit: '36' });
              if (!reset && page.nextCursor) params.set('cursor', page.nextCursor);
              const response = await fetch('/api/history?' + params, { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok || !Array.isArray(result.videos)) throw new Error(result.error || 'History could not be loaded.');
              if (reset) {
                // Preserve already loaded pages when the first page is unchanged.
                const first = this.historyVideos.slice(0, result.videos.length);
                const unchanged = first.length === result.videos.length && first.every((v, i) =>
                  v.id === result.videos[i].id && v.lastViewedAt === result.videos[i].lastViewedAt);
                if (unchanged && page.loadedAt && this.historyVideos.length > result.videos.length) {
                  this.historyVideos = [...result.videos, ...this.historyVideos.slice(result.videos.length)];
                } else {
                  this.historyVideos = result.videos;
                  page.nextCursor = result.nextCursor;
                  page.hasMore = result.hasMore;
                  this.homeExpanded = { ...this.homeExpanded, 'history-grid': 3 };
                }
              } else {
                const seen = new Set(this.historyVideos.map(v => v.id));
                this.historyVideos.push(...result.videos.filter(v => !seen.has(v.id)));
                page.nextCursor = result.nextCursor;
                page.hasMore = result.hasMore;
              }
              page.loadedAt = Date.now();
              return true;
            } catch (error) {
              page.error = error.message || 'History could not be loaded.';
              return false;
            } finally { page.loading = false; }
          },
          async showMoreHistory() {
            const key = 'history-grid';
            const target = this.homeNextTarget(key);
            while (this.historyVideos.length < target && this.historyPage.hasMore) {
              const previousCursor = this.historyPage.nextCursor;
              if (!await this.loadHistoryPage()) return;
              if (this.historyPage.nextCursor === previousCursor) return;
            }
            this.toggleHomeMore(key);
          },
          async loadLikedVideos() {
            if (this.likedLoading) return;
            const token = ++this.likedLoadToken;
            this.likedLoading = true;
            this.likedError = '';
            try {
              const response = await fetch(`/api/liked?refresh=${Date.now()}`, { cache: 'no-store' });
              const items = await response.json();
              if (!response.ok) throw new Error(items.error || 'Liked media could not be loaded.');
              if (token === this.likedLoadToken) {
                this.likedVideos = Array.isArray(items) ? items : [];
                this.likedLoadedAt = Date.now();
              }
            } catch (error) {
              if (token === this.likedLoadToken) this.likedError = error.message || 'Liked media could not be loaded.';
            } finally {
              if (token === this.likedLoadToken) this.likedLoading = false;
            }
          },
          async loadKeptVideos() {
            if (this.keptLoading) return;
            const token = ++this.keptLoadToken;
            this.keptLoading = true;
            this.keptError = '';
            try {
              const response = await fetch(`/api/kept?refresh=${Date.now()}`, { cache: 'no-store' });
              const items = await response.json();
              if (!response.ok) throw new Error(items.error || 'Kept media could not be loaded.');
              if (token === this.keptLoadToken) {
                this.keptVideos = Array.isArray(items) ? items : [];
                this.keptLoadedAt = Date.now();
              }
            } catch (error) {
              if (token === this.keptLoadToken) this.keptError = error.message || 'Kept media could not be loaded.';
            } finally {
              if (token === this.keptLoadToken) this.keptLoading = false;
            }
          },
          setDownloadedCollectionFilter(filter) {
            if (!['all', 'liked', 'kept'].includes(filter)) return;
            this.downloadedCollectionFilter = filter;
            this.downloadedVisibleRows = 3;
            try { localStorage.setItem('yourtube-downloaded-collection-filter', filter); } catch {}
          },
          showMoreDownloadedVideos() {
            this.downloadedVisibleRows += 3;
            this.downloadedAutoLoadAt = Date.now();
          },
          async loadShorts() {
            const token = ++this.shortsLoadToken;
            this.shortsLoading = true;
            try {
              const response = await fetch(`/api/shorts?refresh=${Date.now()}`, { cache: 'no-store' });
              const items = await response.json();
              if (!response.ok) throw new Error(items.error || 'Shorts could not be loaded.');
              if (token === this.shortsLoadToken) {
                this.shortsVideos = Array.isArray(items) ? items : [];
                if (this.networkMode === 'online' && this.shortsSource === 'live') {
                  this.addLiveShortsSessionItems(this.shortsVideos);
                  this.mergeLiveShortsPlaylist(this.shortsVideos);
                }
              }
              return Array.isArray(items) ? items : [];
            } catch (error) {
              if (token === this.shortsLoadToken) this.error = error.message || 'Shorts could not be loaded.';
              return [];
            } finally {
              if (token === this.shortsLoadToken) this.shortsLoading = false;
            }
          },
          addLiveShortsSessionItems(items) {
            if (this.networkMode !== 'online' || this.shortsSource !== 'live') return;
            const previousIds = new Set(this.liveShortsSessionIds);
            const ids = new Set();
            for (const video of Array.isArray(items) ? items : []) {
              if (Number(video?.viewCount) !== 0) continue;
              const acquiredAt = Date.parse(video?.lastAcquiredAt || video?.acquiredAt || '');
              const downloadedThisSession = Number(video?.downloaded) === 1 && Number.isFinite(acquiredAt) && acquiredAt >= this.shortsLiveSessionStartedAt;
              if (video?.id && video.kind === 'short' && downloadedThisSession) ids.add(video.id);
            }
            this.liveShortsSessionIds = [...ids];
            window.__yourtubeLiveShortsSessionIds = this.liveShortsSessionIds.slice();
            const changed = ids.size !== previousIds.size || [...ids].some(id => !previousIds.has(id));
            if (changed) {
              try { sessionStorage.setItem('yourtube-live-shorts-ids', JSON.stringify(this.liveShortsSessionIds)); } catch {}
              window.dispatchEvent(new CustomEvent('yourtube-shorts-live-session-set', { detail: { ids: this.liveShortsSessionIds.slice() } }));
            }
          },
          mergeLiveShortsPlaylist(items) {
            if (this.networkMode !== 'online' || this.shortsSource !== 'live' || !this.liveShortsPlaylistActive) return;
            const available = (Array.isArray(items) ? items : []).filter(video => video?.kind === 'short' && !video.notInterested && !video.channelBlocked && !video.deferredFromShorts);
            const availableIds = new Set(available.map(video => video.id));
            const nextIds = this.liveShortsPlaylistIds.filter(id => availableIds.has(id));
            const knownIds = new Set(nextIds);
            const candidates = available.filter(video => {
              if (Number(video.viewCount) !== 0 || knownIds.has(video.id)) return false;
              if (Number(video.downloaded) !== 1) return true;
              const acquiredAt = Date.parse(video.lastAcquiredAt || video.acquiredAt || '');
              return this.liveShortsSessionIds.includes(video.id) && Number.isFinite(acquiredAt) && acquiredAt >= this.shortsLiveSessionStartedAt;
            }).sort((a, b) => {
              const seenAt = video => Date.parse(Number(video.downloaded) === 1 ? video.lastAcquiredAt || video.acquiredAt || '' : video.seenAt || video.sourceSeenAt || '') || 0;
              return seenAt(b) - seenAt(a) || String(a.id).localeCompare(String(b.id));
            });
            for (const video of candidates) {
              nextIds.push(video.id);
              knownIds.add(video.id);
            }
            if (nextIds.length === this.liveShortsPlaylistIds.length && nextIds.every((id, index) => id === this.liveShortsPlaylistIds[index])) return;
            this.liveShortsPlaylistIds = nextIds;
            try { sessionStorage.setItem('yourtube-live-shorts-playlist-ids', JSON.stringify(nextIds)); } catch {}
            window.dispatchEvent(new CustomEvent('yourtube-shorts-live-playlist-update', { detail: { ids: nextIds.slice(), active: true } }));
          },
          async openShortsFeed({ replace = false } = {}) {
            const request = ++shortsFeedOpenRequest;
            const startedAtUrl = location.href;
            if (this.shortsSource === 'live') window.yourtubeResetDeferredShortsSession?.();
            await this.loadShorts();
            if (this.networkMode === 'online' && this.shortsSource === 'live') void window.yourtubeRetryDeferredShorts?.(this.shortsVideos.filter(video => window.yourtubeShortsSources?.allows(video) !== false));
            if (request !== shortsFeedOpenRequest || location.href !== startedAtUrl) return;
            const playable = this.shortsPageVideos[0];
            if (!playable?.id) {
              this.actionError = false;
              this.actionNotice = this.networkMode === 'online' && this.shortsSource === 'live'
                ? 'No unplayed Shorts are waiting in this feed. New unplayed Shorts will appear here as they’re captured.'
                : 'No unplayed Shorts are available locally.';
              return;
            }
            this.primeLocalPlayback(playable);
            const path = `/shorts/${encodeURIComponent(playable.id)}`;
            if (!window.yourtubeNavigate?.(path, { replace })) location.assign(path);
          },
          clearLiveShortsPlaylistState() {
            window.yourtubeResetDeferredShortsSession?.();
            this.liveShortsPlaylistIds = [];
            this.liveShortsPlaylistActive = false;
            try {
              sessionStorage.removeItem('yourtube-live-shorts-playlist-ids');
              sessionStorage.removeItem('yourtube-shorts-batch-groups');
            } catch {}
            window.dispatchEvent(new CustomEvent('yourtube-shorts-live-playlist-update', { detail: { ids: [], active: false } }));
          },
          toggleShortsSource() {
            if (this.networkMode !== 'online') return;
            this.shortsSource = this.shortsSource === 'live' ? 'local' : 'live';
            try { localStorage.setItem('yourtube-shorts-source', this.shortsSource); } catch {}
            this.clearLiveShortsPlaylistState();
            window.dispatchEvent(new CustomEvent('yourtube-shorts-source-change', { detail: { source: this.shortsSource } }));
          },
          goHome() { this.activeChip = 'all'; this.setCurrentView('home'); this.refresh(true); },
          openLiveFeed({ replace = false } = {}) {
            this.currentView = 'home';
            this.activeChip = 'live';
            this.homeExpanded = {};
            this.syncBackgroundTrafficPolling();
            const target = '/?view=live';
            const alreadyOnLiveFeed = location.pathname === '/' && new URLSearchParams(location.search).get('view') === 'live';
            if (alreadyOnLiveFeed) return void this.loadHomepageCategory(true);
            if (location.pathname !== '/' && window.yourtubeNavigate) window.yourtubeNavigate(target, { replace });
            else window.history[replace ? 'replaceState' : 'pushState']({}, '', target);
            void this.loadHomepageCategory(true);
          },
          openExploreItem(item) {
            if (item === 'Live') { this.openLiveFeed(); return; }
            const key = String(item || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            const category = this.homepageCategories.find(candidate => candidate.key === key || String(candidate.title || '').toLowerCase() === String(item || '').toLowerCase());
            if (category) { this.currentView = 'home'; this.selectHomepageChip(category); }
          },
          searchLocalFromTeaser() {
            this.searchSource = 'local';
            try { localStorage.setItem('yourtube-search-source', 'local'); } catch {}
            this.beginSearch(this.searchTerm);
          },
          openSearchDropdown() {
            this.searchFocused = true;
            this.searchDropdownVisible = true;
            this.$nextTick(() => {
              const results = document.querySelector('.search-dropdown-results');
              if (results) results.scrollTop = 0;
              this.searchDropdownLastScrollTop = 0;
            });
            if (this.query.trim().length < 2) void this.loadSearchHistory();
          },
          onSearchFocusOut() {
            setTimeout(() => {
              const search = document.querySelector('#watch-search');
              if (search && !search.contains(document.activeElement)) this.finishSearchFlow();
            }, 0);
          },
          finishSearchFlow() {
            this.searchFocused = false;
            this.searchDropdownVisible = false;
            this.query = '';
          },
          async loadSearchHistory() {
            if (this.searchHistoryLoading) return;
            this.searchHistoryLoading = true;
            try {
              const response = await fetch(`/api/search-history?refresh=${Date.now()}`, { cache: 'no-store' });
              const result = response.ok ? await response.json() : [];
              if (response.ok) this.searchHistory = Array.isArray(result) ? result : [];
            } catch {} finally { this.searchHistoryLoading = false; }
          },
          runSearchHistory(item) {
            if (!item?.query) return;
            this.searchSource = item.source === 'local' ? 'local' : 'youtube';
            try { localStorage.setItem('yourtube-search-source', this.searchSource); } catch {}
            this.query = item.query;
            this.searchFocused = true;
            this.searchDropdownVisible = true;
            this.beginSearch(item.query);
            this.$nextTick(() => document.querySelector('#watch-search-input')?.focus({ preventScroll: true }));
          },
          onSearchKeydown(event) {
            if (event.key === 'Escape') {
              this.finishSearchFlow();
              event.currentTarget.blur();
            }
          },
          openFullSearchResults() {
            const term = this.searchTerm;
            this.finishSearchFlow();
            if (term) this.setCurrentView('search');
          },
          toggleSearchSource() {
            this.searchSource = this.searchSource === 'youtube' ? 'local' : 'youtube';
            try { localStorage.setItem('yourtube-search-source', this.searchSource); } catch {}
            if (this.query.trim().length >= 2) this.beginSearch(this.query.trim());
          },
          onSearchInput() {
            const term = this.query.trim().slice(0, 200);
            clearTimeout(this.searchDebounceTimer);
            if (term.length < 2) {
              this.searchRequestToken += 1;
              clearTimeout(this.searchPollTimer);
              clearTimeout(this.searchLivePollTimer);
              clearTimeout(this.searchCollectionTimer);
              clearTimeout(this.searchHistoryTimer);
              this.searchDropdownVisible = this.searchFocused;
              if (this.currentView === 'search') this.setCurrentView('home');
              this.searchLoading = false;
              this.searchResultsReady = false;
              if (this.searchFocused) void this.loadSearchHistory();
              return;
            }
            this.searchDropdownVisible = true;
            this.beginSearch(term);
          },
          beginSearch(term) {
            clearTimeout(this.searchDebounceTimer);
            clearTimeout(this.searchPollTimer);
            clearTimeout(this.searchLivePollTimer);
            clearTimeout(this.searchCollectionTimer);
            clearTimeout(this.searchHistoryTimer);
            clearTimeout(this.searchLivePollTimer);
            clearTimeout(this.searchCollectionTimer);
            this.searchRequestToken += 1;
            const token = this.searchRequestToken;
            this.searchTerm = term;
            this.activeSearchSource = this.searchSource;
            this.searchDropdownLastScrollTop = 0;
            this.searchLastScrollY = window.scrollY || 0;
            const cached = this.readSearchCache(this.searchCacheKey(term, this.activeSearchSource));
            this.searchSessionId = cached?.searchId || crypto.randomUUID();
            this.searchSelectionRecorded = false;
            this.searchHistoryRecordedId = '';
            this.searchDropdownVisible = true;
            this.$nextTick(() => {
              const results = document.querySelector('.search-dropdown-results');
              if (results) results.scrollTop = 0;
              this.searchDropdownLastScrollTop = 0;
            });
            this.searchVideos = cached?.videos?.slice() || [];
            this.localSearchPreview = cached?.localVideos?.slice() || [];
            this.localSearchTotal = Number(cached?.localTotal) || 0;
            this.searchOffset = Number(cached?.offset) || 0;
            this.searchVisibleRows = 3;
            this.searchTotal = Number(cached?.total) || 0;
            this.searchHasMore = Boolean(cached?.hasMore) || this.searchVideos.length > this.searchVisibleCount || Boolean(cached && !cached.complete);
            this.searchResultsReady = Boolean(cached?.complete) || this.searchVideos.length >= 4;
            this.searchStableCount = 0;
            this.searchLastSignature = '';
            this.searchError = '';
            this.searchLoading = !cached || !cached.complete;
            this.searchSessionComplete = cached ? Boolean(cached.complete) || this.networkMode !== 'online' : this.activeSearchSource !== 'youtube' || this.networkMode !== 'online';
            this.searchSessionAcknowledged = Boolean(cached?.complete);
            if (cached?.complete) {
              this.searchLoading = false;
              this.searchResultsReady = true;
            } else if (cached) {
              this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(token), 0);
            } else {
              this.searchDebounceTimer = setTimeout(() => this.pollFirstBatch(token), 250);
            }
            this.searchHistoryTimer = setTimeout(() => this.persistSearchHistory(token), 500);
            if (!cached && this.activeSearchSource === 'youtube' && this.networkMode === 'online') this.searchCollectionTimer = setTimeout(() => this.startSearchCollection(token), 1000);
          },
          async persistSearchHistory(token, selectedVideoId = '') {
            if (token !== this.searchRequestToken || !this.searchSessionId || this.searchHistoryRecordedId === this.searchSessionId) return;
            const searchId = this.searchSessionId;
            const query = this.searchTerm;
            const source = this.activeSearchSource;
            this.searchHistoryRecordedId = searchId;
            try {
              const response = await fetch('/api/search-history', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ searchId, query, source, selectedVideoId }), keepalive: true
              });
              if (!response.ok && this.searchHistoryRecordedId === searchId) this.searchHistoryRecordedId = '';
              if (response.ok && this.searchFocused && this.query.trim().length < 2) void this.loadSearchHistory();
            } catch { if (this.searchHistoryRecordedId === searchId) this.searchHistoryRecordedId = ''; }
          },
          async startSearchCollection(token, { background = false, coordinated = false } = {}) {
            if (this.backgroundTrafficPaused || this.networkMode !== 'online' || token !== this.searchRequestToken || this.activeSearchSource !== 'youtube') return;
            if (!coordinated && window.yourtubeBackgroundTraffic?.run) {
              const searchId = this.searchSessionId;
              const result = await window.yourtubeBackgroundTraffic.run(`search-collection:${searchId}`, () =>
                this.startSearchCollection(token, { coordinated: true }), {
                background, cooldownMs: 60_000
              });
              if (result.status === 'skipped' && background && !this.backgroundTrafficPaused && token === this.searchRequestToken) {
                clearTimeout(this.searchCollectionTimer);
                this.searchCollectionTimer = setTimeout(() => this.startSearchCollection(token, { background: true }), 1200);
              }
              return;
            }
            try {
              const response = await fetch('/api/search-sessions', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ searchId: this.searchSessionId, query: this.searchTerm })
              });
              if (!response.ok) throw new Error('Could not start background YouTube search.');
              if (this.backgroundTrafficPaused || token !== this.searchRequestToken) return;
              window.postMessage({ type: 'yourtube:collect-search', searchId: this.searchSessionId, query: this.searchTerm }, location.origin);
              this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(token), 900);
            } catch (error) {
              if (token === this.searchRequestToken) {
                this.searchError = `${error.message} Showing saved local matches.`;
                this.searchSessionComplete = true;
                this.searchResultsReady = true;
                this.searchLoading = false;
                this.searchHasMore = this.searchVideos.length > this.searchVisibleCount || this.searchOffset < this.searchTotal;
                this.saveSearchCache();
              }
            }
          },
          async pollSearchSession(token) {
            if (this.backgroundTrafficPaused || token !== this.searchRequestToken || !this.searchSessionId) return;
            try {
              const searchId = this.searchSessionId;
              const traffic = window.yourtubeBackgroundTraffic;
              let pollResult;
              if (traffic?.run) {
                pollResult = await traffic.run(`search-session:${searchId}`, async () => {
                  const response = await fetch(`/api/search-sessions/${encodeURIComponent(searchId)}?refresh=${Date.now()}`, { cache: 'no-store' });
                  if (!response.ok && response.status === 404) return { missing: true };
                  if (!response.ok) throw new Error('Background search status is unavailable.');
                  return { session: await response.json() };
                }, { background: true, cooldownMs: 700 });
                if (pollResult.status === 'skipped') {
                  if (!['paused', 'hidden'].includes(pollResult.reason) && !this.searchSessionComplete) {
                    clearTimeout(this.searchLivePollTimer);
                    const retryIn = Math.max(750, Number(pollResult.retryAfterMs) || 900);
                    this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(token), retryIn);
                  }
                  return;
                }
                if (pollResult.status === 'failed') throw pollResult.error;
                pollResult = pollResult.value;
              } else {
                const response = await fetch(`/api/search-sessions/${encodeURIComponent(searchId)}?refresh=${Date.now()}`, { cache: 'no-store' });
                if (!response.ok && response.status === 404) pollResult = { missing: true };
                else {
                  if (!response.ok) throw new Error('Background search status is unavailable.');
                  pollResult = { session: await response.json() };
                }
              }
              if (pollResult?.missing) {
                if (token === this.searchRequestToken) {
                  this.searchSessionComplete = true;
                  this.searchResultsReady = true;
                  this.searchLoading = false;
                  this.searchHasMore = this.searchVisibleCount < this.searchVideos.length || this.searchOffset < this.searchTotal;
                  this.saveSearchCache();
                }
                return;
              }
              const result = pollResult.session;
              if (token !== this.searchRequestToken) return;
              this.searchSessionComplete = ['ready', 'displayed', 'stale'].includes(result.status);
              // Search pages are ordered by the library query. Refresh its first
              // page after collection without mixing in a differently ordered
              // YouTube session or advancing the library offset past unseen rows.
              if (this.searchSessionComplete && this.searchOffset <= 12) {
                const params = new URLSearchParams({ q: this.searchTerm, source: this.activeSearchSource, limit: '12', offset: '0' });
                const response = await fetch(`/api/search?${params}`, { cache: 'no-store' });
                if (!response.ok) throw new Error('Library search is temporarily unavailable.');
                const page = await response.json();
                if (token !== this.searchRequestToken) return;
                this.searchVideos = Array.isArray(page.videos) ? page.videos : [];
                this.searchOffset = this.searchVideos.length;
                this.searchTotal = Number(page.total) || 0;
              }
              if (this.searchVideos.length >= 4 || this.searchSessionComplete) {
                this.searchResultsReady = true;
                this.searchLoading = false;
              }
              this.searchHasMore = this.searchVisibleCount < this.searchVideos.length || this.searchOffset < this.searchTotal || !this.searchSessionComplete;
              this.saveSearchCache();
              if (!this.backgroundTrafficPaused && ['ready', 'displayed'].includes(result.status) && !this.searchSessionAcknowledged) {
                this.searchSessionAcknowledged = true;
                fetch(`/api/search-sessions/${encodeURIComponent(this.searchSessionId)}`, { method: 'POST' }).catch(() => {});
              } else if (!this.backgroundTrafficPaused && !this.searchSessionComplete) {
                clearTimeout(this.searchLivePollTimer);
                this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(token), 900);
              }
            } catch {
              if (!this.backgroundTrafficPaused && token === this.searchRequestToken) {
                clearTimeout(this.searchLivePollTimer);
                this.searchLivePollTimer = setTimeout(() => this.pollSearchSession(token), 1800);
              }
            }
          },
          recordSearchSelection(videoId, event, sourceUrl = '') {
            const targetUrl = new URL(sourceUrl || event?.currentTarget?.href || `/watch/${encodeURIComponent(videoId)}`, location.origin);
            this.primeLocalPlayback(this.searchVideos.find(video => video?.id === videoId) || this.localSearchPreview.find(video => video?.id === videoId));
            this.finishSearchFlow();
            const shouldRecord = !this.searchSelectionRecorded && Boolean(this.searchSessionId);
            if (shouldRecord) {
              if (this.activeSearchSource === 'youtube') targetUrl.searchParams.set('yourtubeSearchId', this.searchSessionId);
              this.searchSelectionRecorded = true;
              this.searchHistoryRecordedId = this.searchSessionId;
              fetch('/api/search-history', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ searchId: this.searchSessionId, query: this.searchTerm, source: this.activeSearchSource, selectedVideoId: videoId }),
                keepalive: true
              }).catch(() => {});
            }
            window.yourtubeNavigate?.(targetUrl.href) || location.assign(targetUrl.href);
          },
          async pollFirstBatch(token) {
            if (token !== this.searchRequestToken || this.searchResultsReady) return;
            try {
              const params = new URLSearchParams({ q: this.searchTerm, source: this.activeSearchSource, limit: '12', offset: '0', refresh: String(Date.now()) });
              const response = await fetch(`/api/search?${params}`, { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Search is temporarily unavailable.');
              if (token !== this.searchRequestToken) return;
              this.localSearchTotal = Number(result.localTotal) || 0;
              this.localSearchPreview = Array.isArray(result.localVideos) ? result.localVideos : [];
              const seenIds = new Set();
              const batch = (Array.isArray(result.videos) ? result.videos : []).filter(video => video?.id && !seenIds.has(video.id) && seenIds.add(video.id));
              this.searchTotal = Number(result.total) || 0;
              if (this.activeSearchSource === 'local') {
                this.searchVideos = batch;
                this.searchOffset = batch.length;
                this.searchHasMore = Boolean(result.hasMore);
                this.searchResultsReady = true;
                this.searchLoading = false;
                this.searchSessionComplete = true;
                this.saveSearchCache();
                return;
              }
              this.searchVideos = batch;
              this.searchOffset = batch.length;
              this.searchHasMore = Boolean(result.hasMore) || batch.length > this.searchVisibleCount || !this.searchSessionComplete;
              this.searchResultsReady = true;
              this.searchLoading = false;
              this.saveSearchCache();
            } catch (error) {
              if (token !== this.searchRequestToken) return;
              this.searchError = error.message || 'Search is temporarily unavailable.';
              this.searchLoading = false;
              this.searchResultsReady = true;
              this.searchHasMore = false;
            }
          },
          async loadMoreSearch() {
            if (!this.searchResultsReady || !this.searchHasMore || this.searchLoading) return;
            this.searchLoading = true;
            this.searchError = '';
            const previousVisibleRows = this.searchVisibleRows;
            this.searchVisibleRows += 3;
            const token = this.searchRequestToken;
            try {
              if (this.searchVisibleCount <= this.searchVideos.length) {
                this.searchLoading = false;
                this.searchHasMore = this.searchVisibleCount < this.searchVideos.length || this.searchOffset < this.searchTotal || !this.searchSessionComplete;
                this.saveSearchCache();
                return;
              }
              const params = new URLSearchParams({ q: this.searchTerm, source: this.activeSearchSource, limit: '12', offset: String(this.searchOffset), refresh: String(Date.now()) });
              const response = await fetch(`/api/search?${params}`, { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'More search results could not be loaded.');
              if (token !== this.searchRequestToken) return;
              this.localSearchTotal = Number(result.localTotal) || this.localSearchTotal;
              if (Array.isArray(result.localVideos)) this.localSearchPreview = result.localVideos;
              const existing = new Set(this.searchVideos.map(video => video.id));
              const batch = (Array.isArray(result.videos) ? result.videos : []).filter(video => video?.id && !existing.has(video.id) && existing.add(video.id));
              this.searchVideos.push(...batch);
              this.searchOffset += Array.isArray(result.videos) ? result.videos.length : 0;
              this.searchTotal = Number(result.total) || this.searchTotal;
              this.searchHasMore = Boolean(result.hasMore) || this.searchVisibleCount < this.searchVideos.length || !this.searchSessionComplete;
              this.saveSearchCache();
            } catch (error) {
              if (token === this.searchRequestToken) {
                this.searchVisibleRows = previousVisibleRows;
                this.searchError = error.message || 'More search results could not be loaded.';
              }
            }
            finally {
              if (token === this.searchRequestToken) this.searchLoading = false;
            }
          },
          onVisibilityChange() { if (document.visibilityState === 'visible') this.onPageResume(); },
          selectHomepageChip(chip) {
            const key = String(chip?.key || 'all');
            if (key === 'live') { this.openLiveFeed(); return; }
            if (this.activeChip === key) return;
            this.activeChip = key;
            this.homeExpanded = {};
            this.homepageCategoryError = '';
            if (new URLSearchParams(location.search).get('view') === 'live') window.history.replaceState({}, '', '/');
            if (key !== 'all') void this.loadHomepageCategory(true);
          },
          async loadHomepageCategory(reset = false) {
            const category = this.activeHomepageCategory || (this.activeChip === 'live' ? { key: 'live', title: 'Live' } : null);
            if (!category) return;
            if (this.homepageCategoryLoading && !reset) return;
            const requestToken = ++this.homepageCategoryRequestToken;
            const offset = reset ? 0 : this.homepageCategoryOffset;
            if (reset) {
              this.homepageCategoryVideos = [];
              this.homepageCategoryOffset = 0;
              this.homepageCategoryHasMore = false;
              this.homepageCategoryTotal = 0;
              this.homepageCategoryLoadedAt = category.lastCapturedAt || '';
            }
            this.homepageCategoryLoading = true;
            this.homepageCategoryError = '';
            try {
              const endpoint = category.key === 'live' ? '/api/live-feed' : `/api/homepage-categories/${encodeURIComponent(category.key)}/videos`;
              const response = await fetch(`${endpoint}?offset=${offset}&limit=24&refresh=${Date.now()}`, { cache: 'no-store' });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(result.error || 'Could not load videos in this category.');
              if (requestToken !== this.homepageCategoryRequestToken || this.activeChip !== category.key) return;
              const current = reset ? [] : this.homepageCategoryVideos;
              const seen = new Set(current.map(video => video.id));
              this.homepageCategoryVideos = [...current, ...(Array.isArray(result.videos) ? result.videos : []).filter(video => video?.id && !seen.has(video.id) && seen.add(video.id))];
              this.homepageCategoryOffset = offset + (Array.isArray(result.videos) ? result.videos.length : 0);
              this.homepageCategoryTotal = Number(result.total) || 0;
              this.homepageCategoryHasMore = result.hasMore === true;
              this.homepageCategoryLoadedAt = category.lastCapturedAt || '';
            } catch (error) {
              if (requestToken === this.homepageCategoryRequestToken) this.homepageCategoryError = error.message || 'Could not load this category.';
            } finally {
              if (requestToken === this.homepageCategoryRequestToken) this.homepageCategoryLoading = false;
            }
          },
          async showMoreHomepageCategory() {
            if (this.homepageCategoryLoading) return;
            if (this.homepageCategoryError) {
              await this.loadHomepageCategory(!this.homepageCategoryVideos.length);
              return;
            }
            const key = `category-${this.activeChip}`;
            if (this.homepageCategoryVideos.length < this.homeNextTarget(key) && this.homepageCategoryHasMore) {
              await this.loadHomepageCategory(false);
              if (this.homepageCategoryError) return;
            }
            this.toggleHomeMore(key);
          },
          orderHomepageLayout(layout, shuffle) {
            if (!shuffle || !Array.isArray(layout?.sections)) return layout;
            const videos = new Map((this.videos || []).map(video => [video.id, video]));
            const sections = layout.sections.map(section => {
              if (section.kind !== 'for-you' && section.key !== 'for-you') return section;
              const buckets = new Map();
              for (const placement of section.placements || []) {
                const video = videos.get(placement.id);
                const acquiredAt = Date.parse(video?.sourceSeenAt || video?.seenAt || video?.acquiredAt || '');
                const ageDays = Number.isFinite(acquiredAt) ? Math.max(0, (Date.now() - acquiredAt) / 86_400_000) : 9999;
                const bucket = Math.floor(ageDays / 2);
                if (!buckets.has(bucket)) buckets.set(bucket, []);
                buckets.get(bucket).push(placement);
              }
              const placements = [...buckets.keys()].sort((a, b) => a - b).flatMap(bucket => {
                const group = buckets.get(bucket);
                for (let index = group.length - 1; index > 0; index--) {
                  const swapIndex = Math.floor(Math.random() * (index + 1));
                  [group[index], group[swapIndex]] = [group[swapIndex], group[index]];
                }
                return group;
              }).map((placement, position) => ({ ...placement, position }));
              return { ...section, placements };
            });
            return { ...layout, sections };
          },
          matching(list = []) { const videos = Array.isArray(list) ? list : []; const query = String(this.query || '').trim().toLowerCase(); return query ? videos.filter(video => `${video?.title || ''} ${video?.channel || ''}`.toLowerCase().includes(query)) : videos; },
          toggleForYouAgeFilter(filter) { this.forYouAgeFilter = this.forYouAgeFilter === filter ? '' : filter; this.homeExpanded = { ...this.homeExpanded, 'for-you': 3 }; },
          homepageRowSize(kind = 'video') { if (kind === 'shorts') return this.homeViewportWidth <= 620 ? 3 : this.homeViewportWidth <= 1200 ? 5 : 6; return this.homeViewportWidth <= 620 ? 2 : this.homeViewportWidth <= 900 ? 3 : 4; },
          homeRowCount(key) { return Math.max(3, Number(this.homeExpanded[key]) || 3); },
          homeNextTarget(key, kind = 'video') { return (this.homeRowCount(key) + 3) * this.homepageRowSize(kind); },
          homeVisibleCount(key, available, kind = 'video') { return Math.min(Math.max(0, Number(available) || 0), this.homeRowCount(key) * this.homepageRowSize(kind)); },
          homeVideoVisibleCount(key, available, magicCount = (this.homepageMagicAssignments[key] || []).length) {
            const rowSize = this.homepageRowSize('video');
            const slots = this.homeRowCount(key) * rowSize;
            const magicSlots = Math.min(Math.max(0, Number(magicCount) || 0), Math.floor((slots - 1) / rowSize));
            return Math.min(Math.max(0, Number(available) || 0), slots - magicSlots);
          },
          homeHasMore(key, available, kind = 'video') { const visibleCount = kind === 'video' ? this.homeVideoVisibleCount(key, available) : this.homeVisibleCount(key, available, kind); return (Number(available) || 0) > visibleCount; },
          toggleHomeMore(key) { this.homeExpanded = { ...this.homeExpanded, [key]: this.homeRowCount(key) + 3 }; },
          onHomeResize() { this.homeViewportWidth = window.innerWidth || this.homeViewportWidth; },
          isCollapsed(key) { return Boolean(this.collapsedSections[key]); },
          toggleSection(key) { this.collapsedSections = { ...this.collapsedSections, [key]: !this.isCollapsed(key) }; },
          isLiveStreamStub(video) {
            if (!video || typeof video !== 'object') return false;
            const duration = String(video.duration || '').trim().toUpperCase();
            const status = String(video.liveStatus || video.live_status || '').trim().toLowerCase();
            const yahooLive = String(video.sourceProvider || '').trim().toLowerCase() === 'yahoo'
              && (String(video.sourceId || '').trim().toLowerCase() === '5a59a610-41d0-315f-925d-1491376872b9'
                || /finance\.yahoo\.com\/video\/yahoo-finance-real-time-market-news--expert-analysis-132707385\.html/i.test(String(video.sourceUrl || video.url || '')));
            return duration === 'LIVE' || video.isLive === true || status === 'is_live' || yahooLive;
          },
          isLiveFeedStub(video, source = '') {
            if (!video || typeof video !== 'object') return false;
            const sourceTab = String(video.sourceTab || '').toLowerCase();
            const sectionKey = String(video.homepageSectionKey || '').toLowerCase();
            const labels = [source, video.sourceLabel, video.sourceDetailLabel].map(value => String(value || '').trim().toLowerCase());
            return this.isLiveStreamStub(video) || Number(video.isLiveFeed) === 1 || sourceTab === 'streams' || sectionKey === 'live' || String(video.section || '').toLowerCase() === 'live' ||
              labels.some(label => label === 'live' || /(?:homepage category\s*[·:]\s*)live(?:$|[·\s])/.test(label) || /[·\s]live$/.test(label));
          },
          iconFor(item) { return ({ 'Your channel': 'user', History: 'history', Playlists: 'playlist', 'Daily Mix': 'music', 'Watch later': 'clock', 'Liked videos': 'heart', 'Your videos': 'video', Music: 'music', 'Movies & TV': 'film', Live: 'live' })[item] || 'video'; },
          subscriptionInitials(name) { return String(name || '•').trim().slice(0, 1).toUpperCase(); },
          async loadHistorySummary() {
            if (this.historySummaryLoading) return;
            this.historySummaryLoading = true;
            this.historySummaryError = '';
            try {
              const response = await fetch('/api/history/summary', { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Playback statistics could not be loaded.');
              this.historySummary = result;
            } catch (error) {
              this.historySummary = null;
              this.historySummaryError = error.message || 'Playback statistics could not be loaded.';
            } finally { this.historySummaryLoading = false; }
          },
          async toggleHistoryOverview() {
            this.historyOverviewExpanded = !this.historyOverviewExpanded;
            if (this.historyOverviewExpanded) await this.loadHistoryOverview();
          },
          async loadHistoryOverview() {
            if (this.historyOverviewLoading || this.historyOverviewRefreshing) return;
            this.historyOverviewLoading = true;
            this.historyOverviewError = '';
            try {
              const response = await fetch('/api/history/overview', { cache: 'no-store' });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Saved library statistics could not be loaded.');
              if (result.snapshot) {
                this.historyOverview = result.snapshot.overview;
                this.historyOverviewCachedAt = result.snapshot.cachedAt;
                if (!result.snapshot.overview?.insights || result.snapshot.overview?.comments?.sampleLimit !== 12) await this.refreshHistoryOverview();
              } else {
                await this.refreshHistoryOverview();
              }
            } catch (error) {
              this.historyOverviewError = error.message || 'Saved library statistics could not be loaded.';
            } finally { this.historyOverviewLoading = false; }
          },
          async refreshHistoryOverview() {
            if (this.historyOverviewRefreshing) return;
            this.historyOverviewRefreshing = true;
            this.historyOverviewError = '';
            try {
              const response = await fetch('/api/history/overview/refresh', { method: 'POST', cache: 'no-store' });
              const result = await response.json();
              if (!response.ok || !result.snapshot) throw new Error(result.error || 'Library statistics could not be refreshed.');
              this.historyOverview = result.snapshot.overview;
              this.historyOverviewCachedAt = result.snapshot.cachedAt;
            } catch (error) {
              this.historyOverviewError = error.message || 'Library statistics could not be refreshed.';
            } finally { this.historyOverviewRefreshing = false; }
          },
          formatHistorySnapshotTime(value) {
            const date = new Date(value);
            return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, {
              dateStyle: 'medium', timeStyle: 'short'
            }) : '';
          },
          formatReadingEstimate(value) {
            const minutes = Math.max(0, Math.ceil(Number(value) || 0));
            if (!minutes) return 'Less than a minute';
            if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
            const totalHours = Math.ceil(minutes / 60);
            const totalDays = Math.floor(totalHours / 24);
            const years = Math.floor(totalDays / 365);
            const months = Math.floor((totalDays % 365) / 30);
            const days = totalDays - years * 365 - months * 30;
            const hours = totalHours % 24;
            const parts = [];
            if (years) parts.push(`${years} ${years === 1 ? 'year' : 'years'}`);
            if (months) parts.push(`${months} ${months === 1 ? 'month' : 'months'}`);
            if (days) parts.push(`${days} ${days === 1 ? 'day' : 'days'}`);
            if (hours) parts.push(`${hours} ${hours === 1 ? 'hour' : 'hours'}`);
            return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
          },
          historyTrackingDate(value) {
            const date = Date.parse(value || '');
            return Number.isFinite(date) ? new Date(date).toLocaleDateString() : 'now';
          },
          sourceMixWidth(value) { return `${Math.max(0, Math.min(100, Number(value) || 0))}%`; },
          formatCount(value) { return new Intl.NumberFormat().format(Number(value) || 0); },
          formatPlaybackTotal(value) {
            const totalSeconds = Math.floor(Math.max(0, Number(value) || 0) / 1000);
            if (totalSeconds < 60) return totalSeconds ? `${totalSeconds}s` : '0s';
            const totalMinutes = Math.floor(totalSeconds / 60);
            const days = Math.floor(totalMinutes / 1440);
            const hours = Math.floor(totalMinutes % 1440 / 60);
            const minutes = totalMinutes % 60;
            if (days) return `${days}d ${hours}h`;
            if (hours) return `${hours}h ${minutes}m`;
            return `${totalMinutes}m`;
          },
          formatAdAvoidedTime(value) {
            const format = seconds => {
              const whole = Math.max(0, Math.floor(Number(seconds) || 0));
              if (whole < 60) return `${whole}s`;
              const minutes = Math.floor(whole / 60);
              const remainder = whole % 60;
              return remainder ? `${minutes}m${remainder}s` : `${minutes}m`;
            };
            const low = Math.max(0, Number(value?.secondsLow) || 0);
            const high = Math.max(low, Number(value?.secondsHigh) || 0);
            return low === high ? format(low) : `${format(low)}–${format(high)}`;
          },
          adAvoidanceLower(value) { return this.formatAdAvoidedTime({ secondsLow: value?.secondsLow, secondsHigh: value?.secondsLow }); },
          adAvoidanceHigher(value) { return this.formatAdAvoidedTime({ secondsLow: value?.secondsHigh, secondsHigh: value?.secondsHigh }); },
          adAvoidanceTooltip(value) {
            return `This is an estimate, not a measured YouTube ad count. It assumes about 3 breaks (2–3 minutes of ads) per 10 minutes of playback. Actual ad load varies by video, viewer, device, and region. Mini-player and simultaneous browser playback are included.`;
          },
          formatDurationBaseline(value) { return value ? `${value.firstWithDuration}/${value.sampled} · ${value.firstRatePercent}%` : '—'; },
          durationBaselineTitle(value) { return value ? `Extension ${value.version}: video length present on first capture for ${value.firstWithDuration} of ${value.sampled} unique stubs (${value.firstRatePercent}%). Latest capture coverage: ${value.latestWithDuration}/${value.sampled} (${value.latestRatePercent}%). ${value.filledLater} stubs gained a video length in a later capture.` : 'Waiting for extension 0.4.0 captures. Existing video rows are excluded from this baseline.'; },
          formatBytes(value) {
            const bytes = Math.max(0, Number(value) || 0);
            if (bytes < 1024) return `${bytes} B`;
            const units = ['KB', 'MB', 'GB', 'TB'];
            let size = bytes / 1024;
            let unit = units[0];
            for (let index = 1; size >= 1024 && index < units.length; index++) { size /= 1024; unit = units[index]; }
            return `${size.toFixed(size >= 100 ? 0 : 1)} ${unit}`;
          },
          reconciliationTimestamp(value) {
            const timestamp = Date.parse(value || '');
            return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : 'Time unavailable';
          },
        }
      }).mount('#app');
