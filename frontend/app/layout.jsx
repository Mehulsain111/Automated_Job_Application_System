import "./globals.css";
import ErrorBoundary from "../components/ErrorBoundary";

export const metadata = {
  title: "Job Application Automation Dashboard",
  description:
    "A modern dashboard for starting the LinkedIn scraping, OpenAI email generation, and Gmail sending pipeline.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body suppressHydrationWarning>
        <ErrorBoundary>{children}</ErrorBoundary>
      </body>
    </html>
  );
}
