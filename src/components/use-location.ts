"use client";

import { useEffect, useRef } from "react";

/** Geolocation has no abort signal. Ignore callbacks superseded by a newer action. */
export function useLocationRequest() {
  const generation = useRef(0);
  useEffect(() => {
    const current = generation;
    return () => { current.current++; };
  }, []);

  function cancel() {
    generation.current++;
  }

  function locate(onPosition: PositionCallback, onError: (message: string) => void, options: PositionOptions) {
    const id = ++generation.current;
    if (!window.isSecureContext) return onError("Location requires a secure HTTPS connection.");
    if (!navigator.geolocation) return onError("Location is unavailable on this device.");
    navigator.geolocation.getCurrentPosition(
      position => {
        if (id === generation.current) onPosition(position);
      },
      error => {
        if (id !== generation.current) return;
        onError(error.code === 1 ? "Location access is blocked. Check your browser permissions."
          : error.code === 3 ? "Location timed out. Try again with a stronger signal."
          : "Your device could not determine its location.");
      },
      options,
    );
  }
  return { locate, cancel };
}
