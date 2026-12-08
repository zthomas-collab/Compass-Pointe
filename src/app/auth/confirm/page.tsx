import { redirect } from "next/navigation";

/** Emailed sign-in and confirmation links were replaced by email + password. Old links land on the sign-in page. */
export default function OldEmailLinkPage() {
  redirect("/signin");
}
