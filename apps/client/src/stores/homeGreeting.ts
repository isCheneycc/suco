const messages = [
  "home.encouragement.capable",
  "home.encouragement.surprise",
  "home.encouragement.worthMaking",
  "home.encouragement.nextIdea",
  "home.encouragement.together",
  "home.encouragement.today",
  "home.encouragement.more",
  "home.encouragement.imagination",
  "home.encouragement.possible",
] as const;

function greeting(hour: number) {
  if (hour < 11) return "home.greetingMorning";
  if (hour < 14) return "home.greetingNoon";
  if (hour < 18) return "home.greetingAfternoon";
  return "home.greetingEvening";
}

/** Sample once per New Session command, even if the blank composer is reused. */
export function pickHomeGreeting(hour = new Date().getHours(), random = Math.random) {
  return {
    greeting: greeting(hour),
    message: messages[Math.floor(random() * messages.length)]!,
  } as const;
}
