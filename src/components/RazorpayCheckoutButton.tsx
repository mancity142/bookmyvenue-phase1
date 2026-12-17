"use client";

import { useEffect, useState } from "react";

type RazorpayInstance = { open: () => void };
type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

const SCRIPT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

const LOAD_ERROR = "Could not load the Razorpay checkout. Check your connection and reload.";

/** INR amount for the button label; kept local so the client bundle never imports server code. */
function rupees(amount: number): string {
  return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

type Props = {
  keyId: string;
  orderId: string;
  /** Deposit amount in whole rupees. */
  amount: number;
  name: string;
  description: string;
  reference: string;
};

/**
 * Opens Razorpay's hosted checkout for an existing order. The browser never
 * marks the deposit paid: it redirects back to the local checkout page and the
 * signed Razorpay webhook does the settlement.
 */
export default function RazorpayCheckoutButton({
  keyId,
  orderId,
  amount,
  name,
  description,
  reference,
}: Props) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (window.Razorpay) {
      setReady(true);
      return;
    }

    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    if (existing) {
      existing.addEventListener("load", () => setReady(true));
      existing.addEventListener("error", () => setError(LOAD_ERROR));
      return;
    }

    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => setReady(true);
    script.onerror = () => setError(LOAD_ERROR);
    document.body.appendChild(script);
  }, []);

  function openCheckout() {
    if (!window.Razorpay) {
      setError("The Razorpay checkout is not ready yet. Wait a moment and try again.");
      return;
    }
    setError("");

    const Checkout = window.Razorpay;
    const checkout = new Checkout({
      key: keyId,
      amount: Math.round(amount * 100),
      currency: "INR",
      name,
      description,
      order_id: orderId,
      handler: () => {
        window.location.assign(`/checkout/${encodeURIComponent(reference)}`);
      },
      modal: {
        ondismiss: () => setError("Payment window closed. You can try again when ready."),
      },
    });
    checkout.open();
  }

  return (
    <>
      <button
        type="button"
        className="button button--accent button--block"
        onClick={openCheckout}
        disabled={!ready}
      >
        {ready ? `Pay ${rupees(amount)} with Razorpay` : "Loading Razorpay checkout…"}
      </button>
      {error && (
        <div className="alert alert--error" style={{ marginTop: "0.9rem" }}>
          {error}
        </div>
      )}
    </>
  );
}
