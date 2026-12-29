"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";
import { DEFAULT_LANGUAGE, getT, type Language, type Translator } from "./index";

const LanguageContext = createContext<Language>(DEFAULT_LANGUAGE);
const WrittenContext = createContext<Language>(DEFAULT_LANGUAGE);

/**
 * The language of everything under it. The root layout sets the page's
 * language (pageLanguage()); a game screen sets the game's, which also sets
 * `<html lang dir>` while it is on screen, so a right-to-left game lays out
 * right to left from the root.
 */
export function LanguageProvider({
  lang,
  written = lang,
  document: ownsDocument = false,
  children,
}: {
  lang: Language;
  /** The game's language, where the host has switched the desk's own away from it. */
  written?: Language;
  /** Set `<html lang dir>` to this language while mounted. */
  document?: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!ownsDocument) return;
    const html = window.document.documentElement;
    const before = { lang: html.lang, dir: html.dir };
    html.lang = lang;
    html.dir = getT(lang).dir;
    return () => {
      html.lang = before.lang;
      html.dir = before.dir;
    };
  }, [lang, ownsDocument]);
  return (
    <LanguageContext.Provider value={lang}>
      <WrittenContext.Provider value={written}>{children}</WrittenContext.Provider>
    </LanguageContext.Provider>
  );
}

export function useT(): Translator {
  return getT(useContext(LanguageContext));
}

/** For what the pack and the teams wrote, and the option letters the room sees:
 * the game's language, whatever language the desk is in. */
export function useGameT(): Translator {
  return getT(useContext(WrittenContext));
}
