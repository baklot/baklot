export { gradeWords, loudnessWords } from "./words-finishing.ts";

export function lengthWords(frames: number, fps: number): string {
  const total = Math.floor(frames / fps);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  const time = minutes === 0 ? `${seconds} ${seconds === 1 ? "second" : "seconds"}`
    : `${minutes} ${minutes === 1 ? "minute" : "minutes"} ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  return `${frames} frames, ${time} at ${fps} a second.`;
}

export function answeredLine(answered: number, total: number): string {
  return answered === total ? "Every note answered; the replies say how." : `${answered} of your ${total} notes answered; the replies say how.`;
}
