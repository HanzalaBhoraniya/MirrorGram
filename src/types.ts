export interface AccountDTO {
  phone: string;
  masked_phone: string;
  api_id: number;
  username: string | null;
  first_name: string | null;
  account_status: 'active' | 'logged_out' | 'unreachable' | 'unknown' | null;
  status_detail: string | null;
  last_checked_at: number | null;
  premium: number;
  created_at: number;
  updated_at: number;
  has_session: boolean;
}

export interface ChannelDTO {
  channel_id: string; // BigInt-safe string representation of marked channel ID (e.g. "-1002343159658")
  title: string;
  channel_type: 'source' | 'destination';
  username: string | null;
  active: number;
  is_completed: number;
  last_verified_at: number | null;
  created_at: number;
  updated_at: number;
  is_list: boolean;
  access_summary: Array<{
    account_phone: string;
    account_label: string;
    can_read: boolean;
    can_post: boolean;
    is_admin: boolean;
    is_owner: boolean;
    access_state: string;
  }>;
  progress?: {
    last_scanned_id: number;
    last_verified_id: number | null;
    completed_count: number;
    relayed_count: number;
    uncertain_count: number;
    skipped_count: number;
  };
}

export interface ChannelAccessRow {
  account_phone: string;
  channel_id: string;
  channel_type: 'source' | 'destination';
  title: string | null;
  username: string | null;
  can_read: number;
  can_post: number;
  is_admin: number;
  is_owner: number;
  access_state: string;
  permission_detail: string;
  verify_error: string | null;
  last_verified_at: number | null;
  updated_at: number;
}

export interface UncertainRecordDTO {
  source_id: string;
  dest_id: string;
  source_title: string;
  dest_title: string;
  msg_id: number;
  status: string;
  detail: string | null;
  method: string | null;
  timestamp: number;
}

export interface BackupPairSummaryDTO {
  source_id: string;
  dest_id: string;
  source_title: string;
  dest_title: string;
  dest_completed: boolean;
  last_scanned_id: number;
  last_verified_id: number | null;
  updated_at: number;
  completed_count: number;
  relayed_count: number;
  uncertain_count: number;
  skipped_count: number;
  associated_list_title: string | null;
}

export interface RoleDiscoveryResult {
  forwarder: { phone: string; label: string } | null;
  downloader: { phone: string; label: string } | null;
  uploader: { phone: string; label: string } | null;
  standby_uploader: { phone: string; label: string } | null;
  restricted_channel: boolean;
  mode: 'adaptive_native_forward' | 'whole_channel_relay' | 'unavailable';
  probes: Array<{
    phone: string;
    label: string;
    source_rights: string;
    dest_rights: string;
    can_read_source: boolean;
    can_post_dest: boolean;
  }>;
}

export interface RebrandRules {
  enabled: boolean;
  thumbnail_mode: 0 | 1 | 2;
  thumbnail_path: string;
  strip_all_unlisted_links: boolean;
  username_replacements: Record<string, string>;
  link_replacements: Record<string, string>;
  clean_orphan_labels: boolean;
  custom_footer: string;
}

export interface PdfCatalogFile {
  filename: string;
  size_bytes: number;
  created_at: number;
}

export interface DbBackupFile {
  filename: string;
  size_bytes: number;
  created_at: number;
}

export interface JobLogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

export interface ActiveJobState {
  id: string | null;
  type:
    | 'idle'
    | 'backup'
    | 'catchup'
    | 'list_channel'
    | 'pdf_catalog'
    | 'channel_multiplier'
    | 'permission_refresh'
    | 'pin_images';
  status: 'idle' | 'running' | 'stopping' | 'completed' | 'failed' | 'paused_uncertain';
  title: string;
  phase: string;
  action: string;
  started_at: number | null;
  finished_at: number | null;
  overall_done: number;
  overall_total: number | null;
  forwarded_count: number;
  relayed_count: number;
  skipped_count: number;
  flood_count: number;
  flood_seconds_total: number;
  flood_wait_until: number | null;
  flood_label: string;
  protected_done: number;
  protected_total: number;
  wall_active: boolean;
  wall_done: number;
  wall_total: number;
  download_progress: {
    active: boolean;
    label: string;
    file_name: string;
    bytes_done: number;
    bytes_total: number;
    speed_mib_s: number;
    avg_speed_mib_s: number;
  } | null;
  upload_progress: {
    active: boolean;
    label: string;
    file_name: string;
    bytes_done: number;
    bytes_total: number;
    speed_mib_s: number;
    avg_speed_mib_s: number;
  } | null;
  error: string | null;
  result_summary: string | null;
  logs: JobLogEntry[];
}

export interface DashboardSnapshot {
  accounts: AccountDTO[];
  channels: ChannelDTO[];
  access: ChannelAccessRow[];
  uncertain: UncertainRecordDTO[];
  pairs: BackupPairSummaryDTO[];
  pdfs: PdfCatalogFile[];
  backups: DbBackupFile[];
  rebrand: RebrandRules;
  thumbnail_exists: boolean;
  db_stats: {
    path: string;
    size_bytes: number;
    accounts: number;
    channels: number;
    channel_access: number;
    transfer_history: number;
    cursors: number;
    integrity: string;
  };
  job: ActiveJobState;
}

export interface ContactGroupDTO {
  id: number;
  name: string;
  description: string;
  created_at: string;
  member_count: number;
}

export interface ContactGroupMemberDTO {
  group_id: number;
  user_id: string;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  is_mutual: number;
  added_at: string;
}

export interface BroadcastCampaignDTO {
  id: number;
  name: string | null;
  target_summary: string;
  message_template: string;
  media_path: string | null;
  status: string;
  total_count: number;
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  created_at: string;
  updated_at: string;
}

export interface BroadcastRecipientDTO {
  campaign_id: number;
  user_id: string;
  display_name: string | null;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  status: 'pending' | 'sent' | 'skipped' | 'failed';
  error_reason: string | null;
  updated_at: string;
}

export interface AwayCooldownDTO {
  user_id: string;
  display_name: string | null;
  last_replied_at: string;
  reply_count: number;
}

export interface AwayLogDTO {
  id: number;
  user_id: string;
  display_name: string | null;
  incoming_preview: string | null;
  replied_at: string;
}

export type AiProviderName = 'gemini' | 'groq' | 'openrouter' | 'ollama' | 'custom';
export type SttProviderName = 'groq' | 'custom' | 'local';

export interface AiTranscriptDTO {
  chat_id: string;
  msg_id: number;
  source_type: string;
  language: string | null;
  model: string | null;
  transcript: string;
  duration_sec: number | null;
  created_at: string;
}

export interface AiArchiveMessageDTO {
  chat_id: string;
  chat_title: string | null;
  msg_id: number;
  date_iso: string;
  sender_name: string | null;
  text_content: string;
  media_type: string | null;
  link: string | null;
}

export interface AiSearchHitDTO {
  source: 'archive' | 'transcript';
  chat_id: string;
  chat_title: string | null;
  msg_id: number;
  date_iso: string;
  sender_name: string | null;
  text_content: string;
  media_type: string | null;
  link: string | null;
  score: number;
}
