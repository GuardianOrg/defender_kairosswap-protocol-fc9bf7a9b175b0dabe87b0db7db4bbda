export interface AuthorSocials {
  x?: string;
  email?: string;
  linkedin?: string;
}

/**
 * Individual contributors publish as "person"; the protocol itself publishes as
 * "organization" (used for the article's schema.org author type).
 */
export type AuthorType = "person" | "organization";

export interface Author {
  name: string;
  type: AuthorType;
  image: string;
  socials?: AuthorSocials;
}

const authors: Record<string, Author> = {
  Kairos: {
    name: "Kairos",
    type: "organization",
    // The protocol's own byline uses the Kairos logo rather than a headshot.
    image: "/logo.svg",
    socials: {
      x: "https://x.com/KairosSwap",
      linkedin: "https://www.linkedin.com/company/109360283",
    },
  },
  "Kairos Team": {
    name: "Kairos Team",
    type: "organization",
    image: "/authors/kairos-team.png",
    socials: {
      x: "https://x.com/kairosswap",
      email: "team@kairosswap.com",
    },
  },
  "Vince DePalma": {
    name: "Vince DePalma",
    type: "person",
    image: "/authors/vince-depalma.png",
    socials: {
      x: "https://x.com/0xVinnieJames",
      email: "vince@kairosswap.com",
      linkedin: "https://www.linkedin.com/in/vincentdepalma/",
    },
  },
  "Thomas Harrison": {
    name: "Thomas Harrison",
    type: "person",
    image: "/authors/thomas-harrison.png",
    socials: {
      x: "https://x.com/unofficial_thom",
      email: "thomas@kairosswap.com",
      linkedin: "https://www.linkedin.com/in/thomasharrisonscu/",
    },
  },
};

export function getAuthor(name: string): Author {
  return authors[name] ?? { name, type: "person", image: "/authors/kairos-team.png" };
}
