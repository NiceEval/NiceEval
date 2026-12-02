import "./globals.css";

export const metadata = {
  title: "Page not found",
  description: "The requested page does not exist.",
  robots: { index: false },
};

export default function GlobalNotFound() {
  return (
    <html lang="en" data-scroll-behavior="smooth">
      <body>
        <main className="shell recovery-page">
          <h1>Page not found</h1>
          <p>The requested page does not exist.</p>
          <div className="actions">
            <a className="button primary" href="/">
              Home
            </a>
            <a className="button ghost" href="/blog">
              Blog
            </a>
            <a className="button ghost" href="/zh" hrefLang="zh" lang="zh">
              中文首页
            </a>
            <a className="button ghost" href="/zh/blog" hrefLang="zh" lang="zh">
              中文博客
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
