export const isCheckpointOverdue = (checkpoint, now = Date.now()) => {
  if (!checkpoint || checkpoint.reached || !checkpoint.deadline) return false;
  return now > checkpoint.deadline;
};

export const shouldEscalateToLevelThree = ({
  escalationLevel,
  level2ActiveTimeMs,
  timeoutDurationMs = 120000,
  now = Date.now()
}) => {
  if (escalationLevel !== 2) return false;
  if (!level2ActiveTimeMs) return false;
  return (now - level2ActiveTimeMs) >= timeoutDurationMs;
};
