// Mobile OPML re-export + Android cellular-download confirmation. Safe on both PWA and Android (zero @tauri-apps/* imports).
import { t } from '../utils/i18n';
import { getPodcastWifiOnly } from '../utils/opml';
import { askConfirm } from './askSheet';
import { callAndroid, isAndroidNative, type NetworkState } from './platform/androidBridge';

export {
  PODCAST_SUBS_KEY,
  PODCAST_WIFI_ONLY_KEY,
  addPodcastSub,
  cleanPlainText,
  feedDedupKey,
  getPodcastSubs,
  getPodcastWifiOnly,
  isPodcastSubscribed,
  mergePodcastSubs,
  normalizeFeedUrl,
  parseOpml,
  removePodcastSub,
  savePodcastSubs,
  setPodcastWifiOnly,
  type PodcastSub,
} from '../utils/opml';

export async function confirmPodcastDownloadNetwork(): Promise<boolean> {
  if (!isAndroidNative() || !getPodcastWifiOnly()) return true;
  try {
    const net = await callAndroid<NetworkState>('system.networkState');
    if (!net.wifi) {
      return askConfirm({
        title: t('m.cellularTitle'),
        body: t('m.cellularConfirm'),
        confirmLabel: t('m.cellularUseData'),
        cancelLabel: t('m.cellularWaitWifi'),
        dismissAs: false,
        fallback: true,
      });
    }
    return true;
  } catch (e) {
    console.error('[podcast] networkState check failed', e);
    return true;
  }
}
