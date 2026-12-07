"use client";

import { useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bars3Icon, XMarkIcon } from "@heroicons/react/24/outline";
import { useMenuLinks } from "~~/components/Header";
// import Krystals from "~~/components/Krystals";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-eth";
import { useOutsideClick } from "~~/hooks/scaffold-eth";

export const BlueprintHeader = () => {
  const pathname = usePathname();
  const menuLinks = useMenuLinks();
  const burgerMenuRef = useRef<HTMLDetailsElement>(null);

  useOutsideClick(burgerMenuRef, () => {
    burgerMenuRef?.current?.removeAttribute("open");
  });

  return (
    <header className="bph">
      {/* Scan line animation — wrapper clips the moving element */}
      <div className="bph__scanline-track" aria-hidden="true">
        <div className="bph__scanline" />
      </div>

      <nav className="bph__inner">
        {/* ---- LEFT: Burger (mobile) + Logo ---- */}
        <div className="bph__left">
          {/* Mobile burger — only renders below lg */}
          <details className="bph__burger dropdown" ref={burgerMenuRef}>
            <summary className="bph__burger-btn">
              <Bars3Icon className="bph__burger-icon bph__burger-icon--open" />
              <XMarkIcon className="bph__burger-icon bph__burger-icon--close" />
            </summary>
            <ul
              className="bph__mobile-menu dropdown-content"
              onClick={() => burgerMenuRef?.current?.removeAttribute("open")}
            >
              {menuLinks.map(({ label, href, target }) => {
                const isActive = pathname === href;
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      target={target}
                      rel={target ? "noopener noreferrer" : undefined}
                      className={`bph__mobile-link ${isActive ? "bph__mobile-link--active" : ""}`}
                    >
                      {isActive && <span className="bph__mobile-dot" />}
                      {label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </details>

          <Link href="/" className="bph__logo">
            <Image src="/logo-bp.svg" alt="Kairos" width={22} height={22} className="bph__logo-mark" />
            <span className="bph__logo-text">KAIROS</span>
          </Link>
        </div>

        {/* ---- CENTER: Desktop nav ---- */}
        <ul className="bph__nav">
          {menuLinks.map(({ label, href, target }) => {
            const isActive = pathname === href;
            return (
              <li key={href} className="bph__nav-item">
                <Link
                  href={href}
                  target={target}
                  rel={target ? "noopener noreferrer" : undefined}
                  className={`bph__nav-link ${isActive ? "bph__nav-link--active" : ""}`}
                >
                  {isActive && <span className="bph__nav-dot" />}
                  {label}
                  <span className="bph__nav-underline" />
                </Link>
              </li>
            );
          })}
        </ul>

        {/* ---- RIGHT: Krystals + Connect ---- */}
        <div className="bph__right">
          {/* <Krystals /> */}
          <RainbowKitCustomConnectButton />
        </div>
      </nav>
    </header>
  );
};
