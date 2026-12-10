/** Wait a random 1000–2000 ms so downloads run at about a person's pace. */
export function politePause(): Promise<void> {
  const ms = 1000 + Math.floor(Math.random() * 1001);
  return new Promise((resolve) => setTimeout(resolve, ms));
}
