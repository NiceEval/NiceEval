import { notFound } from "next/navigation";
import BenchmarkClient from "../../../components/site-benchmark-client";
import { getNiceEvalBenchmark } from "../../../lib/benchmarks";
import {
  absoluteUrl,
  getBenchmarkDictionary,
  getDictionary,
  hasLocale,
  locales,
  withLocale,
} from "../../../lib/content";
import { JsonLd } from "../../../lib/json-ld";

type LangParams = Promise<{ lang: string }>;

export function generateStaticParams() {
  return locales.map((lang) => ({ lang }));
}

export async function generateMetadata({ params }: { params: LangParams }) {
  const { lang } = await params;
  if (!hasLocale(lang)) return {};
  const dict = getDictionary(lang);
  const path = withLocale(lang, "niceeval-eval");
  return {
    title: dict.titleBenchmark,
    description: dict.benchmarkPage.meta,
    alternates: {
      canonical: path,
      languages: {
        en: withLocale("en", "niceeval-eval"),
        zh: withLocale("zh", "niceeval-eval"),
        "x-default": withLocale("en", "niceeval-eval"),
      },
    },
    openGraph: {
      title: `${dict.titleBenchmark} | NiceEval`,
      description: dict.benchmarkPage.meta,
      type: "website",
      url: path,
      siteName: "NiceEval",
      locale: lang === "zh" ? "zh_CN" : "en_US",
      images: [{ url: "/social-card.png", width: 1200, height: 630, alt: "NiceEval-Eval Benchmark" }],
    },
  };
}

export default async function NiceEvalBenchmarkPage({ params }: { params: LangParams }) {
  const { lang } = await params;
  if (!hasLocale(lang)) notFound();

  const snapshot = getNiceEvalBenchmark();
  const t = getBenchmarkDictionary(lang);

  return (
    <>
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@type": "Dataset",
          name: "NiceEval-Eval Benchmark",
          description: t.benchmarkPage.meta,
          url: absoluteUrl(withLocale(lang, "niceeval-eval")),
          dateModified: snapshot.exportedAt,
          creator: { "@type": "Organization", name: "NiceEval" },
        }}
      />
      <BenchmarkClient snapshot={snapshot} locale={lang} t={t} />
    </>
  );
}
