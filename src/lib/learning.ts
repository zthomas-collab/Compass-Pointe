/** Learning library words shared by the server and the forms. */
export const LEARNING_CATEGORIES = ["PREPAREDNESS", "VOLUNTEER_ONBOARDING", "RESOURCE_REQUESTS", "APPLICATION_WALKTHROUGH", "RECOVERY", "SAFETY", "OTHER"] as const;
export type LearningCategory = (typeof LEARNING_CATEGORIES)[number];
export const LEARNING_CATEGORY_LABELS: Record<LearningCategory, string> = {
  PREPAREDNESS: "Disaster preparedness",
  VOLUNTEER_ONBOARDING: "Volunteer onboarding",
  RESOURCE_REQUESTS: "How to request resources",
  APPLICATION_WALKTHROUGH: "Application walkthroughs",
  RECOVERY: "Recovery guidance",
  SAFETY: "Safety",
  OTHER: "Other",
};
export type LearningKind = "VIDEO" | "ARTICLE";
export const LEARNING_KIND_LABELS: Record<LearningKind, string> = { VIDEO: "Video", ARTICLE: "Article" };
export const LEARNING_STATUSES = ["PENDING_REVIEW", "PUBLISHED", "REJECTED", "ARCHIVED"] as const;
export type LearningStatus = (typeof LEARNING_STATUSES)[number];
export const LEARNING_STATUS_LABELS: Record<LearningStatus, string> = {
  PENDING_REVIEW: "Waiting for review", PUBLISHED: "Published", REJECTED: "Not approved", ARCHIVED: "Archived",
};
