const { ref, computed, onMounted, onBeforeUnmount, nextTick } = Vue;

const HOLODEX_API_BASE = "https://holodex.net/api/v2";
const REFRESH_INTERVAL_MS = 60000;
const API_KEY_STORAGE_KEY = "moviesync.holodexApiKey";

const PAST_PAGE_SIZE = 50; // Holodex /videos 的 limit 官方上限
const BLOCK_COUNT = 2;
const TICK_INTERVAL_MS = 250;
const SEEK_STEP_SECONDS = 3;
const SUPPRESS_WINDOW_MS = 800;

/**
 * 統一 HTMLVideoElement 與 YT.Player 的操作介面，
 * 讓同步邏輯不需要知道底層是哪一種播放器。
 */
const createFileAdapter = (video) => ({
    kind: "file",
    play: () => video.play(),
    pause: () => video.pause(),
    seek: (seconds) => {
        video.currentTime = seconds;
    },
    getTime: () => video.currentTime || 0,
    getDuration: () => (Number.isFinite(video.duration) ? video.duration : 0),
    isPaused: () => video.paused,
    mute: () => {
        video.muted = true;
    },
    unMute: () => {
        video.muted = false;
    },
    setVolume: (percent) => {
        video.volume = Math.min(1, Math.max(0, percent / 100));
    },
    destroy: () => video.pause(),
});

const createYoutubeAdapter = (player) => ({
    kind: "youtube",
    play: () => player.playVideo(),
    pause: () => player.pauseVideo(),
    seek: (seconds) => player.seekTo(seconds, true),
    getTime: () => player.getCurrentTime() || 0,
    getDuration: () => player.getDuration() || 0,
    isPaused: () => player.getPlayerState() === window.YT.PlayerState.PAUSED,
    mute: () => player.mute(),
    unMute: () => player.unMute(),
    setVolume: (percent) => player.setVolume(Math.min(100, Math.max(0, percent))),
    destroy: () => player.destroy(),
});

const app = Vue.createApp({
    setup() {
        const blockIndexes = [];
        for (let i = 0; i < BLOCK_COUNT; i += 1) blockIndexes.push(i);

        const containerState = ref(["input", "input"]); // input or video
        const videoType = ref(["file", "youtube"]); // file or youtube
        const videoSource = ref([null, null]);
        const youtubeURL = ref([null, null]);
        const displayTime = ref(["00:00:00", "00:00:00"]);
        const barValue = ref([0, 0]);
        const volume = ref([100, 100]);
        const isMuted = ref([false, false]);
        const draggingIndex = ref(-1);
        const isPlaying = ref(false);
        const isSyncEnabled = ref(false);
        const isOverlayHidden = ref(false);
        const hasAnyVideo = computed(() =>
            containerState.value.some((state) => state === "video")
        );
        const hasBothVideos = computed(() =>
            containerState.value.every((state) => state === "video")
        );
        const hasFreeSlot = computed(() =>
            containerState.value.some((state) => state === "input")
        );

        // adapter 與 DOM 參照刻意不放進 ref：它們不參與渲染，
        // 且 YT.Player 被 reactive proxy 包住後行為不可靠。
        const adapters = [null, null];
        const videoEls = [null, null];
        let suppressUntil = 0;
        let tickTimer = null;

        const programs = ref([]);
        const isProgramLoading = ref(false);
        const isProgramListCollapsed = ref(false);
        const statusFilter = ref("live");
        const organization = ref("All Vtubers");
        const apiKey = ref("");
        const apiKeyInput = ref("");
        const isApiKeyPanelOpen = ref(false);
        const programError = ref("");
        let refreshTimer = null;

        const isPastDialogOpen = ref(false);
        const pastVideos = ref([]);
        const pastOffset = ref(0);
        const hasMorePast = ref(false);
        const isPastLoading = ref(false);
        const pastError = ref("");
        const pastFilter = ref("");
        const includePastShorts = ref(false);

        onMounted(() => {
            loadIframeAPI();
            apiKey.value = readStoredApiKey();
            apiKeyInput.value = apiKey.value;
            if (apiKey.value) {
                fetchPrograms();
            } else {
                isApiKeyPanelOpen.value = true;
            }
            refreshTimer = setInterval(fetchPrograms, REFRESH_INTERVAL_MS);
            tickTimer = setInterval(tick, TICK_INTERVAL_MS);
            window.addEventListener("keydown", onKeydown);
        });

        onBeforeUnmount(() => {
            if (refreshTimer) clearInterval(refreshTimer);
            if (tickTimer) clearInterval(tickTimer);
            window.removeEventListener("keydown", onKeydown);
        });

        const onKeydown = (event) => {
            if (event.key === "Escape" && isPastDialogOpen.value) closePastDialog();
        };

        const loadIframeAPI = () => {
            const tag = document.createElement("script");
            tag.src = "https://www.youtube.com/iframe_api";
            const firstScriptTag = document.getElementsByTagName("script")[0];
            firstScriptTag.parentNode.insertBefore(tag, firstScriptTag);
        };

        // file:// 的 origin 是 null，YouTube IFrame API 會拒絕播放器設定，
        // 必須透過 http(s) 開啟本頁。
        const isFileProtocol = ref(window.location.protocol === "file:");

        // window.YT 只在 iframe_api 載入後才存在，載入前點節目卡會 crash，
        // 因此統一等 API ready 再建立播放器。
        let ytReadyPromise = null;
        const ensureYoutubeAPI = () => {
            if (ytReadyPromise) return ytReadyPromise;
            ytReadyPromise = new Promise((resolve) => {
                if (window.YT && window.YT.ready) {
                    window.YT.ready(resolve);
                    return;
                }
                const previous = window.onYouTubeIframeAPIReady;
                window.onYouTubeIframeAPIReady = () => {
                    if (typeof previous === "function") previous();
                    resolve();
                };
            });
            return ytReadyPromise;
        };

        // ---- adapter 存取 ----
        // YT.Player 在 ready 前呼叫任何方法都會丟例外，統一在這裡吞掉。
        const withAdapter = (index, callback) => {
            const adapter = adapters[index];
            if (!adapter) return undefined;
            try {
                return callback(adapter);
            } catch (error) {
                console.warn(`adapter[${index}] 操作失敗`, error);
                return undefined;
            }
        };
        const broadcast = (callback) => {
            blockIndexes.forEach((index) => withAdapter(index, callback));
        };
        // 未同步時，單一 block 內發出的操作只作用在自己身上。
        const targetsOf = (index) => (isSyncEnabled.value ? blockIndexes : [index]);

        // 我方主動下指令時開啟抑制窗，避免播放器回報的狀態變化
        // 又被當成使用者操作而再廣播一次（無限迴圈）。
        const suppress = () => {
            suppressUntil = Date.now() + SUPPRESS_WINDOW_MS;
        };
        const isSuppressed = () => Date.now() < suppressUntil;

        // 瀏覽器 autoplay 政策：未經使用者手勢前，非靜音播放會被擋下，
        // 因此在第一次按下播放前一律維持靜音，之後才套用各格自己的設定。
        let audioUnlocked = false;

        const applyAudio = () => {
            blockIndexes.forEach((index) => {
                withAdapter(index, (adapter) => {
                    adapter.setVolume(volume.value[index]);
                    if (!audioUnlocked || isMuted.value[index]) adapter.mute();
                    else adapter.unMute();
                });
            });
        };
        const toggleMute = (index) => {
            audioUnlocked = true;
            isMuted.value[index] = !isMuted.value[index];
            applyAudio();
        };
        const changeVolume = (event, index) => {
            audioUnlocked = true;
            volume.value[index] = Number(event.target.value);
            if (volume.value[index] > 0) isMuted.value[index] = false;
            applyAudio();
        };

        // ---- 同步指令：一律廣播到所有已載入的 block ----
        const playAll = () => {
            audioUnlocked = true;
            suppress();
            broadcast((adapter) => adapter.play());
            applyAudio();
        };
        const pauseAll = () => {
            suppress();
            broadcast((adapter) => adapter.pause());
        };
        const seekFrom = (index, seconds) => {
            suppress();
            targetsOf(index).forEach((i) =>
                withAdapter(i, (adapter) => adapter.seek(Math.max(0, seconds)))
            );
        };
        const anyPlaying = () =>
            blockIndexes.some(
                (index) => withAdapter(index, (adapter) => !adapter.isPaused()) === true
            );
        const isBlockPlaying = (index) =>
            withAdapter(index, (adapter) => !adapter.isPaused()) === true;
        const togglePlayAll = () => {
            if (anyPlaying()) pauseAll();
            else playAll();
        };
        // block 內的播放切換：同步時等同全體控制，未同步時只影響自己。
        const togglePlayFrom = (index) => {
            if (isSyncEnabled.value) {
                togglePlayAll();
                return;
            }
            audioUnlocked = true;
            const playing = isBlockPlaying(index);
            suppress();
            withAdapter(index, (adapter) => (playing ? adapter.pause() : adapter.play()));
            applyAudio();
        };
        const rewindVideo = (index) => {
            const current = withAdapter(index, (adapter) => adapter.getTime()) || 0;
            seekFrom(index, current - SEEK_STEP_SECONDS);
        };
        const forwardVideo = (index) => {
            const current = withAdapter(index, (adapter) => adapter.getTime()) || 0;
            seekFrom(index, current + SEEK_STEP_SECONDS);
        };

        // 開啟同步的當下以第一個已載入的 block 為基準對齊，
        // 否則兩邊仍各自停在原本的進度，同步等於沒有作用。
        const alignBlocks = () => {
            const baseIndex = blockIndexes.find((index) => adapters[index]);
            if (baseIndex === undefined) return;

            const time = withAdapter(baseIndex, (adapter) => adapter.getTime()) || 0;
            const playing = isBlockPlaying(baseIndex);
            suppress();
            blockIndexes.forEach((index) => {
                if (index === baseIndex) return;
                withAdapter(index, (adapter) => {
                    adapter.seek(time);
                    if (playing) adapter.play();
                    else adapter.pause();
                });
            });
        };
        const toggleSync = () => {
            // 只有一格影片時開啟同步沒有意義，但已開啟的狀態必須允許關掉。
            if (!isSyncEnabled.value && !hasBothVideos.value) return;

            isSyncEnabled.value = !isSyncEnabled.value;
            if (isSyncEnabled.value) alignBlocks();
        };

        const tick = () => {
            // 以輪詢反映實際播放狀態，使用者直接操作 YouTube 內建控制列時
            // 頂部按鈕的圖示才會跟著正確切換。
            isPlaying.value = anyPlaying();

            blockIndexes.forEach((index) => {
                if (!adapters[index]) return;
                const time = withAdapter(index, (adapter) => adapter.getTime()) || 0;
                const duration = withAdapter(index, (adapter) => adapter.getDuration()) || 0;
                displayTime.value[index] = secondsToHms(time);
                if (draggingIndex.value !== index) {
                    barValue.value[index] = duration > 0 ? (time / duration) * 100 : 0;
                }
            });
        };

        // ---- File block ----
        const setVideoEl = (index, el) => {
            if (!el) {
                videoEls[index] = null;
                return;
            }
            videoEls[index] = el;
            if (!adapters[index]) {
                adapters[index] = createFileAdapter(el);
                applyAudio();
            }
        };
        const chooseVideo = (event, index) => {
            const file = event.target.files[0];
            if (!file) return;
            const src = window.URL.createObjectURL(file);

            containerState.value[index] = "video";
            videoSource.value[index] = src;
        };
        const togglePlayZone = (event, index) => {
            const el = videoEls[index];
            if (!el) return;
            const videoWidth = el.offsetWidth;
            if (
                event.offsetX > videoWidth / 2 - videoWidth / 6 &&
                event.offsetX < videoWidth / 2 + videoWidth / 6
            ) {
                togglePlayFrom(index);
            }
        };
        const doubleClickHandler = (event, index) => {
            const el = videoEls[index];
            if (!el) return;
            const videoWidth = el.offsetWidth;
            if (event.offsetX < videoWidth / 2 - videoWidth / 6) {
                rewindVideo(index);
            } else if (event.offsetX > videoWidth / 2 + videoWidth / 6) {
                forwardVideo(index);
            }
        };
        const secondsToHms = (seconds) => {
            const number = Number(seconds);
            const h = Math.floor(number / 3600);
            const m = Math.floor((number % 3600) / 60);
            const s = Math.floor((number % 3600) % 60);

            const hDisplay = h >= 10 ? h + "" : "0" + h;
            const mDisplay = m >= 10 ? m + "" : "0" + m;
            const sDisplay = s >= 10 ? s + "" : "0" + s;
            return hDisplay + ":" + mDisplay + ":" + sDisplay;
        };

        // ---- 進度條 ----
        const onBarInput = (event, index) => {
            draggingIndex.value = index;
            barValue.value[index] = Number(event.target.value);
        };
        const onBarCommit = (event, index) => {
            const percent = Number(event.target.value);
            barValue.value[index] = percent;
            draggingIndex.value = -1;

            const duration = withAdapter(index, (adapter) => adapter.getDuration()) || 0;
            if (duration > 0) seekFrom(index, (percent / 100) * duration);
        };

        // ---- YouTube block ----
        const parseYoutubeId = (url) => {
            if (!url) return null;
            const parts = url.split(/[/?=&]/);
            const keywords = ["watch", "youtu.be", "embed", "live"];
            const keyword = keywords.find((k) => parts.includes(k));
            if (!keyword) return null;
            const anchor = keyword === "watch" ? "v" : keyword;
            const id = parts[parts.indexOf(anchor) + 1];
            return id || null;
        };
        const openYoutube = (index, videoId) => {
            destroyAdapter(index);
            videoType.value[index] = "youtube";
            youtubeURL.value[index] = `https://www.youtube.com/watch?v=${videoId}`;
            containerState.value[index] = "video";

            nextTick(() => createYoutubePlayer(index, videoId));
        };
        const confirmURL = (index) => {
            const videoId = parseYoutubeId(youtubeURL.value[index]);
            if (!videoId) {
                alert("無法解析的 YouTube 網址，請確認格式。");
                return;
            }
            openYoutube(index, videoId);
        };
        const createYoutubePlayer = (index, videoId) => {
            ensureYoutubeAPI().then(() => {
                const target = document.getElementById("player" + (index + 1));
                if (!target) return;

                const playerVars = { playsinline: 1 };
                if (!isFileProtocol.value) {
                    playerVars.origin = window.location.origin;
                }

                new window.YT.Player(target, {
                    videoId: videoId,
                    playerVars: playerVars,
                    events: {
                        onReady: (event) => {
                            adapters[index] = createYoutubeAdapter(event.target);
                            applyAudio();
                            suppress();
                            event.target.playVideo();
                        },
                        onStateChange: (event) => onPlayerStateChange(index, event),
                    },
                });
            });
        };
        // 使用者直接操作 YouTube 內建控制列時，把狀態鏡射到其他 block。
        const onPlayerStateChange = (index, event) => {
            if (isSuppressed()) return;
            if (!isSyncEnabled.value) return;
            const state = window.YT.PlayerState;
            if (event.data === state.PLAYING) {
                suppress();
                blockIndexes.forEach((i) => {
                    if (i !== index) withAdapter(i, (adapter) => adapter.play());
                });
                applyAudio();
            } else if (event.data === state.PAUSED) {
                suppress();
                blockIndexes.forEach((i) => {
                    if (i !== index) withAdapter(i, (adapter) => adapter.pause());
                });
            }
        };

        // ---- Block 生命週期 ----
        const changeVideoType = (index, tabName) => {
            videoType.value[index] = tabName;
        };
        const destroyAdapter = (index) => {
            withAdapter(index, (adapter) => adapter.destroy());
            adapters[index] = null;
        };
        const returnToInput = (index) => {
            destroyAdapter(index);
            videoEls[index] = null;

            if (videoSource.value[index]) {
                window.URL.revokeObjectURL(videoSource.value[index]);
                videoSource.value[index] = null;
            }
            youtubeURL.value[index] = null;
            displayTime.value[index] = "00:00:00";
            barValue.value[index] = 0;
            containerState.value[index] = "input";
        };

        // ---- Holodex ----
        const readStoredApiKey = () => {
            try {
                return localStorage.getItem(API_KEY_STORAGE_KEY) || "";
            } catch (error) {
                console.warn("localStorage 不可用，API Key 無法保存", error);
                return "";
            }
        };
        const toggleApiKeyPanel = () => {
            isApiKeyPanelOpen.value = !isApiKeyPanelOpen.value;
            if (isApiKeyPanelOpen.value) {
                apiKeyInput.value = apiKey.value;
            }
        };
        const saveApiKey = () => {
            const trimmed = (apiKeyInput.value || "").trim();
            if (!trimmed) return;

            apiKey.value = trimmed;
            try {
                localStorage.setItem(API_KEY_STORAGE_KEY, trimmed);
            } catch (error) {
                console.warn("localStorage 不可用，API Key 僅在本次工作階段有效", error);
            }
            isApiKeyPanelOpen.value = false;
            fetchPrograms();
        };
        const clearApiKey = () => {
            apiKey.value = "";
            apiKeyInput.value = "";
            programs.value = [];
            programError.value = "";
            try {
                localStorage.removeItem(API_KEY_STORAGE_KEY);
            } catch (error) {
                console.warn("localStorage 不可用", error);
            }
            isApiKeyPanelOpen.value = true;
        };

        const fetchPrograms = async () => {
            if (!apiKey.value) {
                programs.value = [];
                programError.value = "";
                return;
            }

            isProgramLoading.value = true;
            programError.value = "";
            try {
                const params = new URLSearchParams({
                    status: statusFilter.value,
                    type: "stream",
                    include: "live_info",
                    limit: "50",
                    sort: statusFilter.value === "live" ? "live_viewers" : "start_scheduled",
                    order: statusFilter.value === "live" ? "desc" : "asc",
                });
                if (organization.value !== "All Vtubers") {
                    params.append("org", organization.value);
                }

                const response = await fetch(`${HOLODEX_API_BASE}/live?${params.toString()}`, {
                    headers: { "X-APIKEY": apiKey.value },
                });
                if (!response.ok) {
                    console.error("Holodex API error", response.status, response.statusText);
                    programs.value = [];
                    if (response.status === 401 || response.status === 403) {
                        programError.value = "API Key 無效或已被撤銷，請重新設定。";
                        isApiKeyPanelOpen.value = true;
                    } else {
                        programError.value = `讀取失敗 (${response.status})`;
                    }
                    return;
                }
                const data = await response.json();
                programs.value = Array.isArray(data) ? data : [];
            } catch (error) {
                console.error("Failed to fetch Holodex live streams", error);
                programs.value = [];
                programError.value = "無法連線至 Holodex，請檢查網路。";
            } finally {
                isProgramLoading.value = false;
            }
        };
        const selectProgram = (program) => {
            if (!program || !program.id) return;

            // 兩格都已載入時不覆蓋既有影片，使用者需先按 ↩ 釋放其中一格。
            const inputIndex = containerState.value.findIndex((s) => s === "input");
            if (inputIndex === -1) return;

            openYoutube(inputIndex, program.id);
        };
        const changeProgramStatus = (status) => {
            if (statusFilter.value === status) return;
            statusFilter.value = status;
            fetchPrograms();
        };
        const changeOrganization = () => {
            fetchPrograms();
            // 過去直播是依 org 抓的，換組織後既有快取失效
            pastVideos.value = [];
            pastOffset.value = 0;
            hasMorePast.value = false;
            if (isPastDialogOpen.value) fetchPastVideos(true);
        };

        // ---- 過去直播（Past dialog）----
        const fetchPastVideos = async (reset = false) => {
            if (!apiKey.value) {
                pastError.value = "請先設定 Holodex API Key。";
                return;
            }
            if (reset) {
                pastVideos.value = [];
                pastOffset.value = 0;
                hasMorePast.value = false;
            }

            isPastLoading.value = true;
            pastError.value = "";
            try {
                const params = new URLSearchParams({
                    status: "past",
                    type: "stream",
                    limit: String(PAST_PAGE_SIZE),
                    offset: String(pastOffset.value),
                    sort: "available_at",
                    order: "desc",
                });
                if (organization.value !== "All Vtubers") {
                    params.append("org", organization.value);
                }

                const response = await fetch(`${HOLODEX_API_BASE}/videos?${params.toString()}`, {
                    headers: { "X-APIKEY": apiKey.value },
                });
                if (!response.ok) {
                    console.error("Holodex API error", response.status, response.statusText);
                    pastError.value =
                        response.status === 401 || response.status === 403
                            ? "API Key 無效或已被撤銷。"
                            : `讀取失敗 (${response.status})`;
                    return;
                }
                const data = await response.json();
                const list = Array.isArray(data) ? data : [];

                // offset 分頁期間若有新影片寫入，同一筆可能重複出現，需去重以保持 key 唯一
                const seen = new Set(pastVideos.value.map((video) => video.id));
                pastVideos.value = pastVideos.value.concat(
                    list.filter((video) => !seen.has(video.id))
                );
                pastOffset.value += list.length;
                hasMorePast.value = list.length === PAST_PAGE_SIZE;
            } catch (error) {
                console.error("Failed to fetch Holodex past streams", error);
                pastError.value = "無法連線至 Holodex，請檢查網路。";
            } finally {
                isPastLoading.value = false;
            }
        };
        const openPastDialog = () => {
            isPastDialogOpen.value = true;
            if (pastVideos.value.length === 0) fetchPastVideos(true);
        };
        const closePastDialog = () => {
            isPastDialogOpen.value = false;
        };
        const loadMorePast = () => {
            if (isPastLoading.value || !hasMorePast.value) return;
            fetchPastVideos(false);
        };
        const selectPastVideo = (video) => {
            if (!hasFreeSlot.value) return;
            selectProgram(video);
            closePastDialog();
        };

        const filteredPastVideos = computed(() => {
            const keyword = pastFilter.value.trim().toLowerCase();
            return pastVideos.value.filter((video) => {
                if (!includePastShorts.value && video.topic_id === "shorts") return false;
                if (!keyword) return true;

                const channel = video.channel || {};
                return [channel.name, channel.english_name].some((text) =>
                    (text || "").toLowerCase().includes(keyword)
                );
            });
        });
        // 來源已按 available_at 遞減排序，依序累積即可保持日期由新到舊
        const pastGroups = computed(() => {
            const groups = [];
            const byKey = new Map();

            filteredPastVideos.value.forEach((video) => {
                const iso = video.available_at || video.published_at;
                if (!iso) return;

                const date = new Date(iso);
                const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
                let group = byKey.get(key);
                if (!group) {
                    group = { key, label: formatDateGroup(date), items: [] };
                    byKey.set(key, group);
                    groups.push(group);
                }
                group.items.push(video);
            });
            return groups;
        });
        const formatDateGroup = (date) =>
            date.toLocaleDateString(undefined, {
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                weekday: "short",
            });
        const formatClockTime = (iso) => {
            if (!iso) return "";
            return new Date(iso).toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
            });
        };
        const formatDuration = (seconds) => {
            if (!seconds) return "";
            return secondsToHms(seconds);
        };
        const toggleProgramList = () => {
            isProgramListCollapsed.value = !isProgramListCollapsed.value;
        };
        // 一鍵收掉各 block 疊在畫面上的控制列，留下純影片。
        // 節目清單另有自己的摺疊按鈕，不在此連動。
        const toggleOverlay = () => {
            isOverlayHidden.value = !isOverlayHidden.value;
        };
        const formatViewers = (count) => {
            if (count >= 1000000) return (count / 1000000).toFixed(1) + "M";
            if (count >= 1000) return (count / 1000).toFixed(1) + "K";
            return String(count);
        };
        const formatStartTime = (iso) => {
            if (!iso) return "";
            const date = new Date(iso);
            const diffMin = Math.round((date - new Date()) / 60000);
            if (diffMin < 0) return "Soon";
            if (diffMin < 60) return `in ${diffMin}m`;
            const diffHour = Math.floor(diffMin / 60);
            if (diffHour < 24) return `in ${diffHour}h`;
            return date.toLocaleDateString();
        };

        return {
            isFileProtocol,
            blockIndexes,
            containerState,
            videoType,
            videoSource,
            youtubeURL,
            displayTime,
            barValue,
            volume,
            isMuted,
            isPlaying,
            isSyncEnabled,
            toggleSync,
            hasAnyVideo,
            hasBothVideos,
            hasFreeSlot,
            setVideoEl,
            toggleMute,
            changeVolume,
            chooseVideo,
            changeVideoType,
            confirmURL,
            returnToInput,
            togglePlayAll,
            togglePlayZone,
            doubleClickHandler,
            onBarInput,
            onBarCommit,
            programs,
            isProgramLoading,
            isProgramListCollapsed,
            statusFilter,
            organization,
            apiKey,
            apiKeyInput,
            isApiKeyPanelOpen,
            programError,
            toggleApiKeyPanel,
            saveApiKey,
            clearApiKey,
            fetchPrograms,
            selectProgram,
            changeProgramStatus,
            changeOrganization,
            isPastDialogOpen,
            pastFilter,
            includePastShorts,
            isPastLoading,
            pastError,
            pastGroups,
            hasMorePast,
            openPastDialog,
            closePastDialog,
            loadMorePast,
            selectPastVideo,
            formatClockTime,
            formatDuration,
            toggleProgramList,
            isOverlayHidden,
            toggleOverlay,
            formatViewers,
            formatStartTime,
        };
    },
});

app.mount("#vueEntry");
