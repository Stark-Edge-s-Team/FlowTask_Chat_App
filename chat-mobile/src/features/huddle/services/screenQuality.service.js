import { Dimensions, PixelRatio, Platform } from 'react-native';

// Favor readable text over frame rate while staying within mobile hardware encoder limits.
export const SCREEN_CAPTURE_VIDEO = {width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:15,max:15}};
export const SCREEN_MAX_BITRATE = 4_000_000;
export const SCREEN_ENCODING = {maxBitrate:SCREEN_MAX_BITRATE,maxFramerate:15,scaleResolutionDownBy:1};
export const ANDROID_SCREEN_MAX_DIMENSION = 1920;

export function getAndroidScreenScale(widthPx, heightPx, maxDimension = ANDROID_SCREEN_MAX_DIMENSION) {
  const longest = Math.max(Number(widthPx) || 0, Number(heightPx) || 0);
  if (!longest || longest <= maxDimension) return 1;
  return Number(Math.max(0.35, Math.min(1, maxDimension / longest)).toFixed(2));
}

export function getScreenCaptureConstraints() {
  if (Platform.OS !== 'android') {
    return { video: true, audio: false };
  }
  const { width = 0, height = 0 } = Dimensions.get('screen') || {};
  const ratio = PixelRatio.get() || 1;
  const resolutionScale = getAndroidScreenScale(width * ratio, height * ratio);
  return {
    video: true,
    audio: false,
    android: { resolutionScale },
  };
}

export function createMobileScreenShareMetadata(platformOS = Platform.OS) {
  const id = `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    state: 'active',
    sourceType: 'screen',
    sourceLabel: platformOS === 'ios' ? 'iPhone Screen' : 'Android Screen',
    startedAt: Date.now(),
    systemAudio: false,
  };
}

export function prepareScreenTrack(track) {
  if(track)track.contentHint='detail';
}

export async function configureScreenSender(sender) {
  if(!sender?.track || !sender.getParameters || !sender.setParameters)return;
  const parameters=sender.getParameters();
  // A newly reserved transceiver has no negotiated encoding yet.
  if(!parameters.encodings?.length)return;
  parameters.degradationPreference='maintain-resolution';
  parameters.encodings=parameters.encodings.map(encoding=>({...encoding,...SCREEN_ENCODING}));
  await sender.setParameters(parameters);
}
