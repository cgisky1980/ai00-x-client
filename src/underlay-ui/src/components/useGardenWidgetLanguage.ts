import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export function useGardenWidgetLanguage() {
  const [language, setLanguage] = useState(() => document.documentElement.lang);

  useEffect(() => {
    let active = true;
    let revision = 0;
    const readLanguage = () => {
      const request = ++revision;
      void invoke<string>("i18n_get_current_language").then((locale) => {
        if (active && request === revision) setLanguage(locale);
      }).catch(() => {});
    };

    const channel = typeof BroadcastChannel === "undefined"
      ? undefined
      : new BroadcastChannel("ai00-x-settings-sync");
    channel?.addEventListener("message", ({ data }) => {
      if (data?.type === "language:changed" && typeof data.payload === "string") {
        revision++;
        setLanguage(data.payload);
      }
    });
    window.addEventListener("focus", readLanguage);
    readLanguage();

    return () => {
      active = false;
      channel?.close();
      window.removeEventListener("focus", readLanguage);
    };
  }, []);

  return language.startsWith("zh");
}
