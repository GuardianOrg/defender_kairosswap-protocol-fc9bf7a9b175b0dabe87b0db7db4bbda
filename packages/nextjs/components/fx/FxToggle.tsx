"use client";

import { useEffect } from "react";
import { SpeakerWaveIcon, SpeakerXMarkIcon } from "@heroicons/react/24/outline";
import { type FxPrefs, useFxSettings } from "~~/services/fx/fxSettings";
import { playSfx } from "~~/services/fx/sfx";

const ROWS: { key: keyof FxPrefs; label: string; hint: string }[] = [
  { key: "sound", label: "Sounds", hint: "Trade and market sound effects" },
  { key: "effects", label: "Animations", hint: "Confetti and live swap bubbles" },
];

/** Header control: the speaker shows whether sounds are on; the menu toggles sounds and animations. */
export const FxToggle = () => {
  const prefs = useFxSettings();
  const { hydrate } = prefs;
  useEffect(() => hydrate(), [hydrate]);

  const toggle = (key: keyof FxPrefs) => {
    const on = !prefs[key];
    prefs.set({ [key]: on });
    // Turning sounds on plays the quiet market pop, so the choice is heard immediately.
    if (on && key === "sound") playSfx("marketSwap");
  };

  const Icon = prefs.sound ? SpeakerWaveIcon : SpeakerXMarkIcon;

  return (
    <div className="dropdown dropdown-end">
      <button
        type="button"
        tabIndex={0}
        aria-label={prefs.sound ? "Sound and effects settings (sound on)" : "Sound and effects settings (muted)"}
        className="btn btn-ghost btn-circle btn-sm"
      >
        <Icon className="h-5 w-5" aria-hidden="true" />
      </button>
      <ul
        tabIndex={0}
        className="dropdown-content menu z-[70] mt-2 w-64 rounded-box border border-base-content/10 bg-base-200 p-2 shadow-xl"
      >
        {ROWS.map(row => (
          <li key={row.key}>
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span className="flex flex-col">
                <span className="font-medium">{row.label}</span>
                <span className="text-xs text-base-content/60">{row.hint}</span>
              </span>
              <input
                type="checkbox"
                className="toggle toggle-primary toggle-sm"
                checked={prefs[row.key]}
                onChange={() => toggle(row.key)}
              />
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
};
