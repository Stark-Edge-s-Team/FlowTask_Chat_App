import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { Minus, Plus, RotateCcw } from 'lucide-react-native';

export const MIN_SCREEN_ZOOM = 1;
export const MAX_SCREEN_ZOOM = 4;
export const SCREEN_ZOOM_STEP = 0.5;
export const DOUBLE_TAP_SCREEN_ZOOM = 2;
export const MAX_NATIVE_RENDER_SCALE = 2.5;

export function getNativeRenderScale(zoom, maxRenderScale = MAX_NATIVE_RENDER_SCALE) {
  if (!Number.isFinite(zoom) || zoom <= 1.05) return 1;
  return Math.min(Math.round(zoom * 10) / 10, maxRenderScale);
}

export function clampZoom(value, min = MIN_SCREEN_ZOOM, max = MAX_SCREEN_ZOOM) {
  'worklet';
  return Math.min(Math.max(value, min), max);
}

export function getPanBounds(scale, containerWidth, containerHeight) {
  'worklet';
  if (scale <= 1 || containerWidth <= 0 || containerHeight <= 0) {
    return { maxX: 0, maxY: 0 };
  }
  return {
    maxX: (containerWidth * scale - containerWidth) / 2,
    maxY: (containerHeight * scale - containerHeight) / 2,
  };
}

export function clampPan(tx, ty, scale, containerWidth, containerHeight) {
  'worklet';
  const { maxX, maxY } = getPanBounds(scale, containerWidth, containerHeight);
  const x = Math.min(Math.max(tx, -maxX), maxX);
  const y = Math.min(Math.max(ty, -maxY), maxY);
  return {
    x: x === 0 ? 0 : x,
    y: y === 0 ? 0 : y,
  };
}

function roundZoomDisplay(value) {
  'worklet';
  return Math.round(value * 10) / 10;
}

/**
 * Local-only zoomable and pannable container for received Huddle screen-sharing streams.
 * Runs pinch, 1-finger pan, and double-tap gestures on the UI thread via Reanimated + RNGH,
 * and exposes synchronized +, -, and Reset controls.
 */
function ZoomableScreenShare({
  children,
  streamKey,
  style,
  toolbarStyle,
  maxZoom = MAX_SCREEN_ZOOM,
  minZoom = MIN_SCREEN_ZOOM,
  zoomStep = SCREEN_ZOOM_STEP,
  testIDPrefix = 'screen-zoom',
}) {
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [zoomDisplay, setZoomDisplay] = useState(minZoom);

  const scale = useSharedValue(minZoom);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);

  const savedScale = useSharedValue(minZoom);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const pinchFocalX = useSharedValue(0);
  const pinchFocalY = useSharedValue(0);

  const containerWidth = useSharedValue(0);
  const containerHeight = useSharedValue(0);

  const renderScale = useMemo(() => getNativeRenderScale(zoomDisplay), [zoomDisplay]);
  const renderScaleShared = useSharedValue(1);

  useLayoutEffect(() => {
    renderScaleShared.value = renderScale;
  }, [renderScale, renderScaleShared]);

  const syncZoomDisplay = useCallback((nextScale) => {
    setZoomDisplay(Math.round(nextScale * 10) / 10);
  }, []);

  const resetZoomImmediate = useCallback(() => {
    scale.value = minZoom;
    translateX.value = 0;
    translateY.value = 0;
    savedScale.value = minZoom;
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
    setZoomDisplay(minZoom);
  }, [minZoom, scale, translateX, translateY, savedScale, savedTranslateX, savedTranslateY]);

  useEffect(() => {
    resetZoomImmediate();
    // Only reset zoom when the active streamKey changes (e.g. new share or fullscreen toggle)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamKey]);

  const handleLayout = useCallback(
    (event) => {
      const { width, height } = event.nativeEvent.layout;
      if (width <= 0 || height <= 0) return;
      containerWidth.value = width;
      containerHeight.value = height;
      setContainerSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      );
      const clamped = clampPan(translateX.value, translateY.value, scale.value, width, height);
      translateX.value = clamped.x;
      translateY.value = clamped.y;
    },
    [containerWidth, containerHeight, scale, translateX, translateY]
  );

  const applyZoomLevel = useCallback(
    (targetScale, animate = true) => {
      const nextScale = clampZoom(Math.round(targetScale * 10) / 10, minZoom, maxZoom);
      const clamped = clampPan(
        translateX.value,
        translateY.value,
        nextScale,
        containerWidth.value,
        containerHeight.value
      );
      const nextX = nextScale <= minZoom ? 0 : clamped.x;
      const nextY = nextScale <= minZoom ? 0 : clamped.y;

      if (animate) {
        scale.value = withTiming(nextScale, { duration: 180 });
        translateX.value = withTiming(nextX, { duration: 180 });
        translateY.value = withTiming(nextY, { duration: 180 });
      } else {
        scale.value = nextScale;
        translateX.value = nextX;
        translateY.value = nextY;
      }

      savedScale.value = nextScale;
      savedTranslateX.value = nextX;
      savedTranslateY.value = nextY;
      setZoomDisplay(nextScale);
    },
    [
      minZoom,
      maxZoom,
      scale,
      translateX,
      translateY,
      savedScale,
      savedTranslateX,
      savedTranslateY,
      containerWidth,
      containerHeight,
    ]
  );

  const handleZoomIn = useCallback(() => {
    applyZoomLevel(zoomDisplay + zoomStep);
  }, [applyZoomLevel, zoomDisplay, zoomStep]);

  const handleZoomOut = useCallback(() => {
    applyZoomLevel(zoomDisplay - zoomStep);
  }, [applyZoomLevel, zoomDisplay, zoomStep]);

  const handleResetZoom = useCallback(() => {
    applyZoomLevel(minZoom);
  }, [applyZoomLevel, minZoom]);

  const pinchGesture = useMemo(
    () =>
      Gesture.Pinch()
        .onStart((event) => {
          savedScale.value = scale.value;
          savedTranslateX.value = translateX.value;
          savedTranslateY.value = translateY.value;
          pinchFocalX.value = event.focalX - containerWidth.value / 2;
          pinchFocalY.value = event.focalY - containerHeight.value / 2;
        })
        .onUpdate((event) => {
          const nextScale = clampZoom(savedScale.value * event.scale, minZoom, maxZoom);
          const ratio = savedScale.value > 0 ? nextScale / savedScale.value : 1;
          const currentFocalX = event.focalX - containerWidth.value / 2;
          const currentFocalY = event.focalY - containerHeight.value / 2;
          const deltaFocalX = currentFocalX - pinchFocalX.value;
          const deltaFocalY = currentFocalY - pinchFocalY.value;

          const rawX =
            savedTranslateX.value * ratio + pinchFocalX.value * (1 - ratio) + deltaFocalX;
          const rawY =
            savedTranslateY.value * ratio + pinchFocalY.value * (1 - ratio) + deltaFocalY;

          const clamped = clampPan(
            rawX,
            rawY,
            nextScale,
            containerWidth.value,
            containerHeight.value
          );
          scale.value = nextScale;
          translateX.value = clamped.x;
          translateY.value = clamped.y;
        })
        .onEnd(() => {
          if (scale.value < minZoom + 0.05) {
            scale.value = withTiming(minZoom, { duration: 150 });
            translateX.value = withTiming(0, { duration: 150 });
            translateY.value = withTiming(0, { duration: 150 });
            savedScale.value = minZoom;
            savedTranslateX.value = 0;
            savedTranslateY.value = 0;
            runOnJS(syncZoomDisplay)(minZoom);
          } else {
            savedScale.value = scale.value;
            savedTranslateX.value = translateX.value;
            savedTranslateY.value = translateY.value;
            runOnJS(syncZoomDisplay)(roundZoomDisplay(scale.value));
          }
        }),
    [
      minZoom,
      maxZoom,
      scale,
      translateX,
      translateY,
      savedScale,
      savedTranslateX,
      savedTranslateY,
      pinchFocalX,
      pinchFocalY,
      containerWidth,
      containerHeight,
      syncZoomDisplay,
    ]
  );

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .minPointers(1)
        .maxPointers(1)
        .onStart(() => {
          savedTranslateX.value = translateX.value;
          savedTranslateY.value = translateY.value;
        })
        .onUpdate((event) => {
          if (scale.value <= minZoom + 0.01) {
            translateX.value = 0;
            translateY.value = 0;
            return;
          }
          const clamped = clampPan(
            savedTranslateX.value + event.translationX,
            savedTranslateY.value + event.translationY,
            scale.value,
            containerWidth.value,
            containerHeight.value
          );
          translateX.value = clamped.x;
          translateY.value = clamped.y;
        })
        .onEnd(() => {
          savedTranslateX.value = translateX.value;
          savedTranslateY.value = translateY.value;
        }),
    [minZoom, scale, translateX, translateY, savedTranslateX, savedTranslateY, containerWidth, containerHeight]
  );

  const doubleTapGesture = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .maxDistance(20)
        .onEnd((event, success) => {
          if (!success) return;
          if (scale.value > minZoom + 0.05) {
            scale.value = withTiming(minZoom, { duration: 200 });
            translateX.value = withTiming(0, { duration: 200 });
            translateY.value = withTiming(0, { duration: 200 });
            savedScale.value = minZoom;
            savedTranslateX.value = 0;
            savedTranslateY.value = 0;
            runOnJS(syncZoomDisplay)(minZoom);
            return;
          }

          const targetScale = clampZoom(DOUBLE_TAP_SCREEN_ZOOM, minZoom, maxZoom);
          const tapX = event.x - containerWidth.value / 2;
          const tapY = event.y - containerHeight.value / 2;
          const ratio = targetScale / scale.value;
          const clamped = clampPan(
            tapX * (1 - ratio),
            tapY * (1 - ratio),
            targetScale,
            containerWidth.value,
            containerHeight.value
          );

          scale.value = withTiming(targetScale, { duration: 200 });
          translateX.value = withTiming(clamped.x, { duration: 200 });
          translateY.value = withTiming(clamped.y, { duration: 200 });
          savedScale.value = targetScale;
          savedTranslateX.value = clamped.x;
          savedTranslateY.value = clamped.y;
          runOnJS(syncZoomDisplay)(roundZoomDisplay(targetScale));
        }),
    [
      minZoom,
      maxZoom,
      scale,
      translateX,
      translateY,
      savedScale,
      savedTranslateX,
      savedTranslateY,
      containerWidth,
      containerHeight,
      syncZoomDisplay,
    ]
  );

  const composedGesture = useMemo(
    () => Gesture.Simultaneous(doubleTapGesture, pinchGesture, panGesture),
    [doubleTapGesture, pinchGesture, panGesture]
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value / (renderScaleShared.value || 1) },
    ],
  }));

  const isAtMinZoom = zoomDisplay <= minZoom;
  const isAtMaxZoom = zoomDisplay >= maxZoom;

  return (
    <View style={[styles.wrapper, style]}>
      <View
        style={styles.viewport}
        onLayout={handleLayout}
        testID={`${testIDPrefix}-viewport`}
      >
        <GestureDetector gesture={composedGesture}>
          <Animated.View
            style={[
              styles.content,
              containerSize.width > 0 && containerSize.height > 0
                ? { width: containerSize.width, height: containerSize.height }
                : null,
              animatedStyle,
            ]}
            testID={`${testIDPrefix}-content`}
          >
            <View
              style={
                containerSize.width > 0 && containerSize.height > 0
                  ? {
                      width: containerSize.width * renderScale,
                      height: containerSize.height * renderScale,
                    }
                  : styles.innerFill
              }
              testID={`${testIDPrefix}-render-surface`}
            >
              {children}
            </View>
          </Animated.View>
        </GestureDetector>
      </View>

      {/* Visible Local Zoom Controls */}
      <View style={[styles.toolbar, toolbarStyle]} testID={`${testIDPrefix}-toolbar`}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Zoom out shared screen"
          disabled={isAtMinZoom}
          onPress={handleZoomOut}
          testID={`${testIDPrefix}-out`}
          style={[styles.controlBtn, isAtMinZoom && styles.controlBtnDisabled]}
        >
          <Minus size={16} color="#FFFFFF" />
        </Pressable>

        <Text style={styles.zoomLabel} testID={`${testIDPrefix}-label`}>
          {`${zoomDisplay.toFixed(1)}x`}
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Zoom in shared screen"
          disabled={isAtMaxZoom}
          onPress={handleZoomIn}
          testID={`${testIDPrefix}-in`}
          style={[styles.controlBtn, isAtMaxZoom && styles.controlBtnDisabled]}
        >
          <Plus size={16} color="#FFFFFF" />
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reset shared screen zoom"
          disabled={isAtMinZoom}
          onPress={handleResetZoom}
          testID={`${testIDPrefix}-reset`}
          style={[styles.resetBtn, isAtMinZoom && styles.controlBtnDisabled]}
        >
          <RotateCcw size={14} color="#E2E8F0" />
          <Text style={styles.resetText}>Reset</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    flex: 1,
    width: '100%',
  },
  viewport: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: '#000000',
    justifyContent: 'center',
    alignItems: 'center',
  },
  content: {
    flex: 1,
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'visible',
  },
  innerFill: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 12,
    backgroundColor: 'rgba(15, 23, 42, 0.92)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(148, 163, 184, 0.25)',
    zIndex: 20,
    elevation: 20,
  },
  controlBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(51, 65, 85, 0.95)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  controlBtnDisabled: {
    opacity: 0.38,
  },
  zoomLabel: {
    color: '#F8FAFC',
    fontSize: 12,
    fontWeight: '700',
    minWidth: 38,
    textAlign: 'center',
  },
  resetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(51, 65, 85, 0.95)',
    marginLeft: 4,
  },
  resetText: {
    color: '#E2E8F0',
    fontSize: 12,
    fontWeight: '600',
  },
});

export default React.memo(ZoomableScreenShare);
