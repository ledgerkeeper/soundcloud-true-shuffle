type ShuffleMode = "likes" | "tracks" | "reposts" | "all";

type RuntimeQueueEntry = {
  index: number | null;
  url: string;
  title: string;
  artist: string;
  artworkUrl: string | null;
};

type ShuffleProgress = {
  phase: string;
  message: string;
  fetchedCount?: number;
  completed?: number;
  total?: number;
  updatedAt: number;
};

type UpdateInfo = {
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string;
  hasUpdate: boolean;
  dismissedVersion?: string | null;
  checkedAt: number;
};

type ScUser = {
  id?: number;
  username?: string;
  permalink?: string;
  avatar_url?: string | null;
};

type ScTrack = {
  id?: number;
  urn?: string;
  uri?: string;
  title?: string;
  permalink?: string;
  permalink_url?: string;
  artwork_url?: string | null;
  streamable?: boolean;
  policy?: string;
  state?: string;
  user?: ScUser | null;
  publisher_metadata?: { artist?: string | null } | null;
};

type ScPlaylist = {
  id?: number;
  uri?: string;
  title?: string;
  secret_token?: string | null;
  track_count?: number;
  tracks_uri?: string;
  tracks?: Array<ScTrack | { track?: ScTrack | null }>;
};

type ScCollectionItem = {
  track?: ScTrack | null;
  playlist?: ScPlaylist | null;
  set?: ScPlaylist | null;
} & Partial<ScTrack> & Partial<ScPlaylist>;

type ScCollectionResponse = {
  collection?: ScCollectionItem[];
  tracks?: ScCollectionItem[];
  next_href?: string | null;
};

type BackgroundRuntimeRequest = (
  | { type: "GET_STATUS"; requesterTabId?: number | null }
  | { type: "GET_QUEUE"; requesterTabId?: number | null; maxItems?: number; query?: string }
  | { type: "STOP_SHUFFLE" }
  | { type: "PLAY_QUEUE_INDEX"; tabId?: number | null; index: number }
  | { type: "RESHUFFLE_REMAINING"; tabId?: number | null }
  | { type: "SET_AUTO_RESHUFFLE"; enabled: boolean }
  | { type: "TAKE_OVER_TAB"; tabId: number }
  | { type: "CHECK_UPDATES"; force?: boolean }
  | { type: "DISMISS_UPDATE"; version: string }
  | { type: "START_SHUFFLE_CONTEXT"; mode: ShuffleMode; url: string; tabId?: number | null }
  | { type: "START_SHUFFLE_LIKES"; tabId?: number | null }
  | { type: "START_SHUFFLE_PLAYLIST"; url: string; tabId?: number | null }
  | { type: "START_SHUFFLE_PLAYLISTS"; url: string; tabId?: number | null }
  | { type: "TRACK_FINISHED" }
  | { type: "SKIP_NEXT"; tabId?: number | null }
  | { type: "SKIP_PREV"; tabId?: number | null }
) & { action?: never };

type ContentRuntimeRequest = (
  | { action: "GET_CURRENT_CONTEXT" }
  | {
      action: "SC_SHUFFLE_STATE";
      isShuffling: boolean;
      isActiveTab: boolean;
      count: number;
      currentIndex: number;
      activeTabId: number | null;
      currentEntry: RuntimeQueueEntry | null;
      sourceLabel?: string | null;
      autoReshuffle?: boolean;
      progress?: ShuffleProgress | null;
    }
  | { action: "SC_SHUFFLE_PROGRESS"; progress: ShuffleProgress | null }
  | { action: "NAVIGATE_AND_PLAY"; url: string; title?: string }
  | { action: "ENSURE_PLAYING"; url: string; title?: string }
) & { type?: never };

type RuntimeRequest = BackgroundRuntimeRequest | ContentRuntimeRequest;
type StartShuffleContextRequest = Extract<BackgroundRuntimeRequest, { type: "START_SHUFFLE_CONTEXT" }>;
type StartShufflePlaylistRequest = Extract<BackgroundRuntimeRequest, { type: "START_SHUFFLE_PLAYLIST" }>;
type StartShufflePlaylistsRequest = Extract<BackgroundRuntimeRequest, { type: "START_SHUFFLE_PLAYLISTS" }>;
type ShuffleStateMessage = Extract<ContentRuntimeRequest, { action: "SC_SHUFFLE_STATE" }>;

type RuntimeResponse = {
  ok?: boolean;
  success?: boolean;
  superseded?: boolean;
  error?: string;
  count?: number;
  mode?: string;
  title?: string;
  isShuffling?: boolean;
  isActiveTab?: boolean;
  currentIndex?: number;
  activeTabId?: number | null;
  currentEntry?: RuntimeQueueEntry | null;
  upNextEntries?: RuntimeQueueEntry[];
  remainingCount?: number;
  matchedCount?: number;
  sourceLabel?: string | null;
  autoReshuffle?: boolean;
  progress?: ShuffleProgress | null;
  updateInfo?: UpdateInfo | null;
  playlists?: number;
};
