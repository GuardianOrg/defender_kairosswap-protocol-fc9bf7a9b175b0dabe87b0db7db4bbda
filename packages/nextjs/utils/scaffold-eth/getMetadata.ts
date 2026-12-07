import type { Metadata } from "next";

// const baseUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
//   ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
//   : `http://localhost:${process.env.PORT || 3000}`;
export const baseUrl = "https://kairosswap.com";
// Bump ?v= whenever thumbnail.png changes: social sites and CDNs cache the image by URL.
export const defaultOgImagePath = "/thumbnail.png?v=2";
// Animated og:video twin of thumbnail.png, rendered by scripts/og-video/render.mjs. Same ?v= rule.
export const defaultOgVideoPath = "/thumbnail.mp4?v=1";

/** og:video entry for an MP4 under public/. Platforms that don't play og:video fall back to og:image. */
export const ogVideo = (relativePath: string, size?: { width: number; height: number }) => ({
  url: `${baseUrl}${relativePath}`,
  type: "video/mp4",
  ...size,
});
export const defaultOgVideo = ogVideo(defaultOgVideoPath, { width: 1200, height: 630 });
const titleTemplate = "%s | Kairos";

export const getMetadata = ({
  title,
  description,
  imageRelativePath = defaultOgImagePath,
}: {
  title: string;
  description: string;
  imageRelativePath?: string;
}): Metadata => {
  // Only the default image has a video twin; a page with its own image gets no og:video.
  const videos = imageRelativePath === defaultOgImagePath ? [defaultOgVideo] : [];
  const imageUrl = `${baseUrl}${imageRelativePath}`;

  return {
    metadataBase: new URL(baseUrl),
    title: {
      default: title,
      template: titleTemplate,
    },
    description: description,
    // "./" resolves against metadataBase + the current route, so every page
    // emits a self-referencing canonical.
    alternates: {
      canonical: "./",
    },
    // The manifest <link> lives in app/layout.tsx so it can carry crossOrigin="use-credentials"
    // (the Metadata API cannot). Without it browsers fetch the manifest anonymously, which behind
    // Amplify's basic-auth gate 401s with a Basic challenge and re-prompts for the password forever.
    openGraph: {
      title: {
        default: title,
        template: titleTemplate,
      },
      description: description,
      images: [
        {
          url: imageUrl,
        },
      ],
      videos,
    },
    twitter: {
      title: {
        default: title,
        template: titleTemplate,
      },
      description: description,
      images: [imageUrl],
    },
    icons: {
      icon: [{ url: "/favicon.svg", sizes: "any", type: "image/svg+xml" }],
      apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
    },
    // Home-screen app on iOS: launches without Safari UI and draws under a translucent status bar
    // (the header pads itself with env(safe-area-inset-top)).
    appleWebApp: {
      capable: true,
      title: "Kairos",
      statusBarStyle: "black-translucent",
    },
    formatDetection: {
      telephone: false,
    },
  };
};
