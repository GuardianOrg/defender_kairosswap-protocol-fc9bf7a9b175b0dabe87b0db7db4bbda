"use client";

import { type ReactNode, createContext, useContext, useEffect, useMemo, useRef, useState } from "react";

export type SceneProps = {
  children?: ReactNode;
  /** Layout utilities for the wrapper. */
  className?: string;
};

/** The side the scene leans to: Down nudges the blue orb up. */
export type SceneTone = "up" | "down";

type SceneApi = {
  setTone: (tone: SceneTone | undefined) => void;
  flashLock: () => void;
};

const SceneContext = createContext<SceneApi | null>(null);

/** How long the teal orb stays brightened when a position opens (§3.9). */
const LOCK_FLASH_MS = 1200;

/**
 * The /get-started scene (§2 row 0): the `.trade-scene` wrapper pinned to the dark theme (styles/trade.css's tokens)
 * with the Aurora atmosphere behind it. The orbs and the noise are the site's own decorations (one fixed layer for
 * the whole page, as the iOS rule needs), placed and tinted for the scene by styles/trade.css; the 64px grid is this
 * scene's own, absolute under the headline. No sky, no stars, no horizon. Phones get static, unblurred orbs.
 *
 * app/get-started/page.tsx renders it around the intro, the loading state and the flow, so they share the tokens and
 * the orbs never remount. Nothing inside may sit in a transformed or filtered ancestor of it.
 */
export const Scene = ({ children, className = "" }: SceneProps) => {
  const [tone, setTone] = useState<SceneTone | undefined>();
  const [lock, setLock] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const api = useMemo<SceneApi>(
    () => ({
      setTone,
      flashLock: () => {
        clearTimeout(timer.current);
        setLock(true);
        timer.current = setTimeout(() => setLock(false), LOCK_FLASH_MS);
      },
    }),
    [],
  );
  return (
    <SceneContext.Provider value={api}>
      <div
        className={`trade-scene ${className}`}
        data-theme="dark"
        data-tone={tone}
        data-lock={lock ? "on" : undefined}
      >
        <div className="ts-scene__grid" aria-hidden="true" />
        {children}
      </div>
    </SceneContext.Provider>
  );
};

/**
 * Leans the scene to a side while the caller is mounted (TradeFlow, with the chosen side): Down raises the blue orb
 * and dims the teal one; Up or none leaves them. Outside a Scene it does nothing.
 */
export const useSceneTone = (tone: SceneTone | undefined) => {
  const scene = useContext(SceneContext);
  useEffect(() => {
    scene?.setTone(tone);
  }, [scene, tone]);
  useEffect(() => () => scene?.setTone(undefined), [scene]);
};

const noop = () => undefined;

/**
 * The scene's part of "the neck opens" (§1.2): call the returned function once when the lock plays, and on desktop the
 * teal orb swells and brightens for 1.2s (never under reduced motion; styles/trade.css). Outside a Scene it does
 * nothing.
 */
export const useSceneLockFlash = () => useContext(SceneContext)?.flashLock ?? noop;
