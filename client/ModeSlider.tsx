import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, Pressable, Text, View } from "react-native";
import type { TodoMode } from "../shared/settings";

export const TODO_MODE_OPTIONS: ReadonlyArray<{
  value: TodoMode;
  label: string;
  description: string;
}> = [
  {
    value: "manual",
    label: "Manual",
    description:
      "Manual: you have to type in everything. Add to-do opens a form for the title and summary; nothing is generated or added automatically.",
  },
  {
    value: "auto_add",
    label: "Auto-Add",
    description:
      "Auto-Add: one click adds a todo from the latest chat moment with an AI-written title and summary, but it doesn't add anything by itself.",
  },
  {
    value: "full_auto",
    label: "Full Auto",
    description:
      "Full Auto: to-do items are automatically added and completed based on user interactions in Paseo.",
  },
];

export function todoModeLabel(mode: TodoMode): string {
  return TODO_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? "Full Auto";
}

export function todoModeDescription(mode: TodoMode): string {
  return (
    TODO_MODE_OPTIONS.find((option) => option.value === mode)?.description ??
    TODO_MODE_OPTIONS[2]!.description
  );
}

// Full Auto carries the sparkle icon, so its segment gets a little extra width
// to keep the label and icon comfortably padded like the other two segments.
const SEGMENT_FLEX = [1, 1.04, 1.28] as const;
const SEGMENT_FLEX_TOTAL = SEGMENT_FLEX.reduce((sum, value) => sum + value, 0);
const TRACK_BORDER = 1;
const TRACK_PADDING = 2;

type SliderGeometry = { trackWidth: number; segmentWidths: number[] };

// Keep the last measured panel geometry per context so fresh workspace panels
// paint the selected thumb at its final size/position on their first frame.
const geometryCache = new Map<string, SliderGeometry>();

function readCachedGeometry(key: string, fallback: SliderGeometry): SliderGeometry {
  return geometryCache.get(key) ?? fallback;
}

function writeCachedGeometry(key: string, patch: Partial<SliderGeometry>): void {
  const current = geometryCache.get(key) ?? { trackWidth: 0, segmentWidths: [] };
  geometryCache.set(key, {
    trackWidth: patch.trackWidth ?? current.trackWidth,
    segmentWidths: patch.segmentWidths ?? current.segmentWidths,
  });
}

type WebThumbNode = {
  style?: { transition?: string };
};

/**
 * Three-position Mode slider: Manual | Auto-Add | Full Auto. The selected
 * thumb slides between positions and each segment is directly pressable.
 */
export const ModeSlider = memo(function ModeSlider({
  value,
  onChange,
  disabled,
  theme,
  measureKey = "default",
}: {
  value: TodoMode;
  onChange(mode: TodoMode): void;
  disabled?: boolean;
  theme: PluginTheme;
  /** Separate cached measurements for differently sized instances (panel/settings). */
  measureKey?: string;
}) {
  const selectedIndex = Math.max(
    0,
    TODO_MODE_OPTIONS.findIndex((option) => option.value === value),
  );
  const initialGeometry = readCachedGeometry(measureKey, { trackWidth: 0, segmentWidths: [] });
  const [trackWidth, setTrackWidth] = useState(initialGeometry.trackWidth);
  const [segmentWidths, setSegmentWidths] = useState<number[]>(initialGeometry.segmentWidths);
  const slide = useRef(new Animated.Value(selectedIndex)).current;
  const webThumbRef = useRef<View>(null);
  const isWeb = Platform.OS === "web";

  function recordSegmentWidth(index: number, width: number) {
    if (!(width > 0)) return;
    setSegmentWidths((previous) => {
      if (
        previous.length === TODO_MODE_OPTIONS.length &&
        previous.every((value, i) => Math.abs(value - (i === index ? width : value)) < 0.1)
      ) {
        return previous;
      }
      const next = [
        ...(previous.length === TODO_MODE_OPTIONS.length
          ? previous
          : TODO_MODE_OPTIONS.map(() => 0)),
      ];
      next[index] = width;
      writeCachedGeometry(measureKey, { segmentWidths: next });
      return next;
    });
  }

  useEffect(() => {
    if (isWeb) return;
    const animation = Animated.timing(slide, {
      toValue: selectedIndex,
      duration: 180,
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [isWeb, selectedIndex, slide]);

  const styles = useMemo(
    () => ({
      track: {
        position: "relative" as const,
        flexDirection: "row" as const,
        alignItems: "stretch" as const,
        height: 34,
        padding: 2,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      disabled: {
        opacity: 0.5,
      },
      thumb: {
        position: "absolute" as const,
        top: 2,
        bottom: 2,
        left: 2,
        borderRadius: 7,
        backgroundColor: theme.colors.accent,
      },
      segment: {
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 5,
        paddingHorizontal: 4,
        borderRadius: 7,
      },
      fullAutoSparkle: {
        width: 14,
        height: 14,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      segmentText: {
        flexShrink: 1,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      segmentTextSelected: {
        color: theme.colors.accentForeground,
      },
    }),
    [theme],
  );

  const contentWidth = Math.max(
    0,
    trackWidth - TRACK_BORDER * 2 - TRACK_PADDING * 2,
  );
  const segmentFraction = SEGMENT_FLEX.map((flex) => flex / SEGMENT_FLEX_TOTAL);
  const fallbackWidths = segmentFraction.map((fraction) => contentWidth * fraction);
  const measuredTotal = segmentWidths.reduce((sum, width) => sum + width, 0);
  const hasMeasuredWidths =
    contentWidth > 0 &&
    segmentWidths.length === TODO_MODE_OPTIONS.length &&
    segmentWidths.every((width) => width > 0) &&
    Math.abs(measuredTotal - contentWidth) < 1;
  const segmentThumbWidths = hasMeasuredWidths ? segmentWidths : fallbackWidths;
  const thumbOffsets = [0, 1, 2].map((index) =>
    segmentThumbWidths.slice(0, index).reduce((sum, width) => sum + width, 0),
  );
  const selectedThumbWidth = segmentThumbWidths[selectedIndex] ?? 0;
  const selectedThumbOffset = thumbOffsets[selectedIndex] ?? 0;
  const translateX = slide.interpolate({
    inputRange: [0, 1, 2],
    outputRange: thumbOffsets,
  });
  const thumbWidth = slide.interpolate({
    inputRange: [0, 1, 2],
    outputRange: segmentThumbWidths,
  });
  const hasThumb = contentWidth > 0;

  // On web, use a concrete style with a CSS transition. Unlike an Animated
  // interpolation that only mounts after the first layout, this paints the
  // thumb in its final place on the very first frame of a freshly mounted
  // workspace panel while still smoothly sliding when the mode changes.
  useLayoutEffect(() => {
    if (!isWeb || !hasThumb) return;
    const node = webThumbRef.current as unknown as WebThumbNode | null;
    if (!node?.style) return;
    node.style.transition =
      "transform 180ms cubic-bezier(0.33, 1, 0.68, 1), width 180ms cubic-bezier(0.33, 1, 0.68, 1)";
  }, [isWeb, hasThumb]);

  return (
    <View
      accessibilityLabel="Mode"
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0) {
          setTrackWidth(nextWidth);
          writeCachedGeometry(measureKey, { trackWidth: nextWidth });
        }
      }}
      style={[styles.track, disabled ? styles.disabled : null]}
    >
      {hasThumb ? (
        isWeb ? (
          <View
            ref={webThumbRef}
            pointerEvents="none"
            style={[
              styles.thumb,
              {
                width: selectedThumbWidth,
                transform: [{ translateX: selectedThumbOffset }],
              },
            ]}
          />
        ) : (
          <Animated.View
            pointerEvents="none"
            style={[styles.thumb, { width: thumbWidth, transform: [{ translateX }] }]}
          />
        )
      ) : null}
      {TODO_MODE_OPTIONS.map((option, index) => {
        const selected = option.value === value;
        const laidOut = hasThumb;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityLabel={`${option.label} mode`}
            accessibilityState={{ selected, disabled: Boolean(disabled) }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            onLayout={(event) => recordSegmentWidth(index, event.nativeEvent.layout.width)}
            style={({ pressed }) => [
              styles.segment,
              { flexGrow: SEGMENT_FLEX[index] ?? 1, flexBasis: 0 },
              pressed ? { opacity: 0.75 } : null,
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.segmentText,
                {
                  color: selected
                    ? laidOut
                      ? theme.colors.accentForeground
                      : theme.colors.accent
                    : theme.colors.foregroundMuted,
                },
                selected && laidOut ? styles.segmentTextSelected : null,
              ]}
            >
              {option.label}
            </Text>
            {option.value === "full_auto" ? (
              <View
                accessible
                accessibilityLabel="Full Auto item"
                style={styles.fullAutoSparkle}
              >
                <Icon
                  name="Sparkles"
                  size={14}
                  color={selected ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                />
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});
