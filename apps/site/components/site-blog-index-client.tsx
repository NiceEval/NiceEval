"use client";

import { useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { initAnalytics, track } from "../src/analytics";
import type { LocalizedBlogPost } from "../lib/blog";
import { withLocale, type BlogDictionary, type Locale } from "../lib/content";
import { Header } from "./site-header";
import { PostMeta } from "./site-blog-post-meta";

export default function BlogIndexClient({
  t,
  locale,
  blogPosts,
}: {
  t: BlogDictionary;
  locale: Locale;
  blogPosts: LocalizedBlogPost[];
}) {
  useEffect(() => {
    initAnalytics();
    if (process.env.NODE_ENV === "development") {
      import("react-grab");
    }
  }, []);

  return (
    <>
      <Header locale={locale} t={t} route={{ name: "blog" }} />
      <main>
        <section className="blog-page shell">
          <div className="blog-hero">
            <p className="eyebrow">{t.blogPage.eyebrow}</p>
            <h1>{t.blogPage.title}</h1>
            <p>{t.blogPage.intro}</p>
          </div>
          <div className="blog-section-head">
            <h2>{t.blogPage.latest}</h2>
          </div>
          {blogPosts.length > 0 ? (
            <div className="blog-list">
              {blogPosts.map((post, index) => (
                <article className="blog-card" key={post.slug}>
                  {post.cover ? (
                    <div className="blog-card-art">
                      <Image
                        src={post.cover}
                        alt=""
                        fill
                        sizes="(max-width: 680px) calc(100vw - 68px), (max-width: 980px) calc(95vw - 52px), (max-width: 1228px) 34vw, 410px"
                        loading={index === 0 ? "eager" : undefined}
                        fetchPriority={index === 0 ? "high" : undefined}
                      />
                    </div>
                  ) : (
                    <div className="blog-card-art" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </div>
                  )}
                  <div className="blog-card-copy">
                    <span className="post-kicker">{post.content.category}</span>
                    <h3 id={`title-${post.slug}`}>{post.content.title}</h3>
                    <p>{post.content.description}</p>
                    <PostMeta postCopy={post.content} t={t} />
                    <Link
                      className="button primary"
                      href={withLocale(locale, `blog/${post.slug}`)}
                      aria-labelledby={`read-${post.slug} title-${post.slug}`}
                      onClick={() => track("Open Blog Post", { slug: post.slug, locale })}
                    >
                      <span id={`read-${post.slug}`}>{t.blogPage.read}</span>
                      <ChevronRight size={15} />
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <p className="blog-empty">{t.blogPage.empty}</p>
          )}
        </section>
      </main>
    </>
  );
}
