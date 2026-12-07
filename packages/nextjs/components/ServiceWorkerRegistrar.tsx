"use client";

import { useEffect } from "react";

// Hosts where the service worker is registered. Every other deployed host (dev, testnet, beta,
// Amplify preview URLs) sits behind Amplify's Basic-auth password protection or may do so later.
// A service worker that answers navigations there breaks the login: once the browser's saved
// credentials expire, the worker's fetch gets the 401 and Chrome renders it as a blank page
// instead of showing the password prompt.
const SERVICE_WORKER_HOSTS = new Set(["kairosswap.com", "www.kairosswap.com"]);

/**
 * Registers public/sw.js, which makes Kairos installable as a PWA and serves an offline page when
 * a navigation fails. Production hosts only: in `next dev` a service worker would outlive hot
 * reloads and make local debugging confusing, and on password-protected hosts it hides the
 * login prompt (see SERVICE_WORKER_HOSTS). Elsewhere it unregisters any worker left installed by
 * an earlier build.
 */
export const ServiceWorkerRegistrar = () => {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production" || !SERVICE_WORKER_HOSTS.has(window.location.hostname)) {
      navigator.serviceWorker
        .getRegistrations()
        .then(registrations => Promise.all(registrations.map(registration => registration.unregister())))
        .catch(() => {
          // Nothing to clean up if storage is blocked.
        });
      return;
    }
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // Registration can fail in private windows or with storage blocked; the app works without it.
    });
  }, []);
  return null;
};

export default ServiceWorkerRegistrar;
