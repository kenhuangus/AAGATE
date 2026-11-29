import Link from "next/link";
import { getMaestroThreatModelForNow } from "@/lib/maestro-server";
import { MAESTRO_CROSS_LAYER_THREATS } from "@/lib/maestro";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

/**
 * The MAESTRO model is live telemetry: it must render on every request,
 * not once at build time. Without this the page would prerender static
 * with the empty build-time stream and never show new flags.
 */
export const dynamic = "force-dynamic";

/**
 * /maestro — server-rendered page. One card per MAESTRO layer: the
 * framework threats with evidence behind them, the threats with no
 * evidence yet, the enabled policies covering the layer, and the
 * plain gap statement when a layer has neither. Every threat row
 * links to its evidence; a threat with no evidence never appears as
 * observed. Mappings marked inferred or uncertain say so on the row.
 */
export default async function MaestroPage() {
  const model = await getMaestroThreatModelForNow();

  return (
    <>
      <PageHeader
        title="MAESTRO Threat Model"
        description={`Generated ${new Date(model.generatedAt).toLocaleString()} · ${model.counts.observedLayers} of 7 layers with observed threats · ${model.counts.coveredLayers} of 7 covered by enabled policies · ${model.counts.gapLayers} with no coverage yet.`}
      />
      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>How to read this page</CardTitle>
            <CardDescription>
              MAESTRO (Multi-Agent Environment, Security, Threat, Risk, and
              Outcome) is the Cloud Security Alliance threat-modeling
              framework for agentic AI, published February 2025. Its seven
              layers and their threats are the framework&apos;s own words —
              see src/app/maestro/README.md for the source and the full
              mapping rationale.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-muted-foreground">
            <p>
              <strong className="text-foreground">Observed</strong> means at
              least one piece of AAGATE evidence — a prompt-injection flag,
              a baseline drift flag, or an incident — maps to that threat.
              Every observed threat links to its evidence.
            </p>
            <p>
              <strong className="text-foreground">Covered</strong> means at
              least one enabled policy maps to the layer. Coverage and
              observation are independent: a layer can be covered with
              nothing observed, or observed with nothing covering it.
            </p>
            <p>
              <strong className="text-foreground">Inferred mapping</strong>{" "}
              means AAGATE judges the signal to be an instance of the
              threat; the framework does not name the mechanism.{" "}
              <strong className="text-foreground">Uncertain mapping</strong>{" "}
              means the inference is weak and other explanations are at
              least as likely. Both are labelled on the row, never asserted
              as fact.
            </p>
            <p>
              <strong className="text-foreground">Indirect signal</strong>{" "}
              means an assessed incident&apos;s AIVSS drivers implicate the
              layer without naming a framework threat. Signals no mapping
              covers are listed under “Unmapped signals” at the bottom,
              never forced onto a layer.
            </p>
            <p>
              Cross-layer threats from the framework —{" "}
              {MAESTRO_CROSS_LAYER_THREATS.map((t) => t.name).join(", ")} —{" "}
              span layers, so they are listed here, not assigned to one.
            </p>
          </CardContent>
        </Card>

        {model.layers.map((layer) => (
          <Card key={layer.number}>
            <CardHeader>
              <CardTitle>
                Layer {layer.number}: {layer.name}{" "}
                {layer.observed ? (
                  <Badge variant="outline" className="border-red-500 text-red-500">Observed</Badge>
                ) : (
                  <Badge variant="outline">Nothing observed</Badge>
                )}{" "}
                {layer.covered ? (
                  <Badge variant="outline" className="border-emerald-500 text-emerald-500">Covered</Badge>
                ) : (
                  <Badge variant="outline" className="border-red-500 text-red-500">Not covered</Badge>
                )}
              </CardTitle>
              <CardDescription>{layer.description}</CardDescription>
            </CardHeader>
            <CardContent>
              {!layer.observed && !layer.covered && (
                <p className="mb-4 text-sm font-medium">
                  No coverage yet — no observed threat and no enabled policy
                  maps to this layer.
                </p>
              )}
              {layer.observedThreats.length > 0 && (
                <>
                  <h3 className="mb-2 text-sm font-medium">Observed threats</h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Threat</TableHead>
                        <TableHead>Mapping</TableHead>
                        <TableHead>Evidence</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {layer.observedThreats.map((observed) => (
                        <TableRow key={observed.threat.id}>
                          <TableCell>
                            <span className="font-medium">{observed.threat.name}</span>
                            <span className="block text-sm text-muted-foreground">
                              {observed.threat.description}
                            </span>
                            <span className="block text-sm text-muted-foreground">
                              {observed.rationale}
                            </span>
                          </TableCell>
                          <TableCell>
                            {observed.confidence === "direct" ? (
                              <Badge variant="outline">Direct</Badge>
                            ) : (
                              <Badge variant="outline">Inferred mapping</Badge>
                            )}{" "}
                            {observed.uncertain && (
                              <Badge variant="outline" className="border-amber-500 text-amber-500">
                                Uncertain mapping
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <ul className="space-y-1">
                              {observed.evidence.map((item) => (
                                <li key={`${item.kind}:${item.id}`}>
                                  <Link href={item.href} className="underline">
                                    {item.label}
                                  </Link>
                                  {item.triaged && (
                                    <span className="text-sm text-muted-foreground"> (triaged)</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </>
              )}
              {layer.indirectSignals.length > 0 && (
                <div className="mt-4">
                  <h3 className="mb-2 text-sm font-medium">
                    Indirect signals — layer implicated, no framework threat named
                  </h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Signal</TableHead>
                        <TableHead>Why this layer</TableHead>
                        <TableHead>Evidence</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {layer.indirectSignals.map((signal, index) => (
                        <TableRow key={`${signal.evidence.id}:${signal.source}:${index}`}>
                          <TableCell>
                            {signal.source === "aivss"
                              ? `AIVSS ${signal.effectClass} — ${signal.metricLabel}`
                              : "Policy violation"}
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {signal.rationale}
                          </TableCell>
                          <TableCell>
                            <Link href={signal.evidence.href} className="underline">
                              {signal.evidence.label}
                            </Link>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
              {layer.unobservedThreats.length > 0 && (
                <p className="mt-4 text-sm text-muted-foreground">
                  No evidence yet for: {layer.unobservedThreats.map((t) => t.name).join(", ")}.
                </p>
              )}
              <p className="mt-4 text-sm">
                Covering policies:{" "}
                {layer.coveringPolicies.length > 0 ? (
                  <strong>{layer.coveringPolicies.join(", ")}</strong>
                ) : (
                  "none — no enabled policy maps to this layer."
                )}
              </p>
            </CardContent>
          </Card>
        ))}

        <Card>
          <CardHeader>
            <CardTitle>Unmapped signals — {model.unmappedSignals.length}</CardTitle>
            <CardDescription>
              Observed signals no mapping covers. They are listed here, never
              forced onto a layer.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {model.unmappedSignals.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Every observed signal maps to at least one layer.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Signal</TableHead>
                    <TableHead>Why it is unmapped</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {model.unmappedSignals.map((signal, index) => (
                    <TableRow key={`${signal.signal}:${index}`}>
                      <TableCell>
                        {signal.href ? (
                          <Link href={signal.href} className="font-medium underline">
                            {signal.signal}
                          </Link>
                        ) : (
                          <span className="font-medium">{signal.signal}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">{signal.detail}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Scorecard agreement</CardTitle>
            <CardDescription>
              The scorecard&apos;s MAESTRO coverage uses the same policy
              mapping as this page, so the two agree on which layers enabled
              policies cover.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm">
              See the{" "}
              <Link href="/scorecard" className="underline">
                Scorecard
              </Link>{" "}
              for the same coverage alongside the AIVSS distribution, or
              fetch this model as JSON at{" "}
              <Link href="/api/maestro" className="font-mono text-sm underline">
                /api/maestro
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
