import { onTestFinished, vi } from "vite-plus/test";

// Leave event-loop scheduling real unless the test exercises a timeout.
export function useClock(now = 1_000_000, mockTimeout = false) {
  vi.useFakeTimers({
    now,
    toFake: mockTimeout ? ["Date", "setTimeout", "clearTimeout"] : ["Date"],
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return (ms: number) => {
    vi.advanceTimersByTime(ms);
  };
}
