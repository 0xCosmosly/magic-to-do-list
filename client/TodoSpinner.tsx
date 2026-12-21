import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { Animated, Easing, Platform } from "react-native";

const DEFAULT_SIZE = 15;
const DURATION_MS = 1050;

const SPINNER_ICON = {
  svg: [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">',
    '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" opacity="0.18"/>',
    '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="16 40.55"/>',
    "</svg>",
  ].join(""),
};

/**
 * A smaller, slightly slower sibling of Paseo's spinner: the same faint ring
 * with a brighter rotating arc, tuned down for an inline todo status row.
 */
export function TodoSpinner({ color, size = DEFAULT_SIZE }: { color: string; size?: number }) {
  const rotation = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(rotation, {
        toValue: 1,
        duration: DURATION_MS,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      rotation.setValue(0);
    };
  }, [rotation]);

  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  return (
    <Animated.View style={{ width: size, height: size, transform: [{ rotate }] }}>
      <Icon icon={SPINNER_ICON} size={size} color={color} />
    </Animated.View>
  );
}
