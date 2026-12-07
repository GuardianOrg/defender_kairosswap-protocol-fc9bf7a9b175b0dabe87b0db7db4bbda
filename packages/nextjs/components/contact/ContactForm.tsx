"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Turnstile, TurnstileInstance } from "@marsidev/react-turnstile";
import toast from "react-hot-toast";
import { API_BASE } from "~~/utils/apiBase";

const CONTACT_ENDPOINT = `${API_BASE}/contact`;
const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

// Mirrors the server-side check in packages/api/src/routes/contact.ts
const isValidEmail = (str: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str);

export const ContactForm = () => {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const turnstileRef = useRef<TurnstileInstance>(null);

  const emailValid = isValidEmail(email.trim());
  const showEmailError = email.trim().length > 0 && !emailValid;
  const canSubmit = name.trim() && emailValid && message.trim() && token && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    setSubmitting(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);

    try {
      const response = await fetch(CONTACT_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, message, turnstileToken: token }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (response.ok) {
        toast.success("Thanks for reaching out. We'll be in touch soon.");
        setName("");
        setEmail("");
        setMessage("");
      } else if (response.status === 403) {
        toast.error("Captcha verification failed. Please try again.");
      } else {
        toast.error("Something went wrong. Please try again or email us directly.");
      }
    } catch {
      toast.error("Network error. Please try again or email us directly.");
    } finally {
      // Turnstile tokens are single-use — reset for the next attempt
      setToken("");
      turnstileRef.current?.reset();
      setSubmitting(false);
    }
  };

  return (
    <div className="card bg-base-200">
      <div className="card-body max-sm:p-4">
        <h2 className="card-title text-2xl mb-2">Get in Touch</h2>
        <p className="text-base sm:text-lg text-base-content/70 mb-4">
          Reach out to discuss how Kairos can support your project. For job applications, please see the careers page.
        </p>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="form-control w-full">
              <div className="label">
                <span className="label-text">Name</span>
              </div>
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                maxLength={100}
                required
                autoComplete="name"
                enterKeyHint="next"
                className="input input-bordered w-full"
                placeholder="Your name"
              />
            </label>

            <label className="form-control w-full">
              <div className="label">
                <span className="label-text">Email</span>
              </div>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                maxLength={200}
                required
                autoComplete="email"
                enterKeyHint="next"
                className={`input input-bordered w-full ${showEmailError ? "input-error" : ""}`}
                placeholder="you@example.com"
              />
              {showEmailError && (
                <div className="label">
                  <span className="label-text-alt text-error">Enter a valid email address</span>
                </div>
              )}
            </label>
          </div>

          <label className="form-control w-full">
            <div className="label">
              <span className="label-text">Message</span>
            </div>
            <textarea
              value={message}
              onChange={e => setMessage(e.target.value)}
              maxLength={5000}
              required
              rows={5}
              className="textarea textarea-bordered w-full"
              placeholder="Tell us about your project or question…"
            />
          </label>

          {TURNSTILE_SITE_KEY ? (
            <Turnstile
              ref={turnstileRef}
              siteKey={TURNSTILE_SITE_KEY}
              onSuccess={setToken}
              onExpire={() => setToken("")}
            />
          ) : (
            <p className="text-sm text-error">Captcha is not configured.</p>
          )}

          <p className="text-xs text-base-content/60">
            We use your name, email and message only to reply to you. Cloudflare Turnstile checks that you&apos;re not a
            bot. See our{" "}
            <Link href="/privacy" className="link link-hover text-primary">
              Privacy Policy
            </Link>
            .
          </p>

          <div className="card-actions">
            <button type="submit" disabled={!canSubmit} className="btn btn-primary max-sm:w-full max-sm:min-h-[50px]">
              {submitting ? <span className="loading loading-spinner loading-sm" /> : "Send Message"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
