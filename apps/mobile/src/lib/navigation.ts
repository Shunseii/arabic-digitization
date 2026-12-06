import { type Href, useFocusEffect, useRouter } from "expo-router";
import { useCallback } from "react";
import { BackHandler } from "react-native";

/**
 * Pops back to the previous screen (left slide, scroll position kept), falling
 * back to `fallback` only when there is no history, e.g. after a deep link.
 *
 * A deep link opens its screen as the only route in the stack, so Android's
 * hardware back would close the app; while the screen is focused it goes to
 * `fallback` instead. Sheets register their own handler later, so they still
 * close first.
 */
export const useGoBack = (fallback: Href) => {
  const router = useRouter();
  const goBack = useCallback(
    () => (router.canGoBack() ? router.back() : router.replace(fallback)),
    [router, fallback],
  );

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        if (router.canGoBack()) return false;
        router.replace(fallback);
        return true;
      });
      return () => sub.remove();
    }, [router, fallback]),
  );

  return goBack;
};
