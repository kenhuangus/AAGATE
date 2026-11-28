"use client"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart"
import { Button } from "@/components/ui/button"
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts"
import type { RiskHistory } from "@/lib/types"
import type { TimeRange } from "@/lib/agent-filters"
import { TIME_RANGE_LABELS } from "@/lib/agent-filters"

const chartConfig = {
  riskScore: {
    label: "Risk Score",
    color: "hsl(var(--chart-1))",
  },
}

interface RiskScoreChartProps {
  data: RiskHistory[];
  title?: string;
  description?: string;
  className?: string;
  /** Optional time-range control; when omitted the chart shows all data. */
  range?: TimeRange;
  onRangeChange?: (range: TimeRange) => void;
  /** Shown when the selected range held no points and all history is displayed instead. */
  rangeNote?: string | null;
}

export function RiskScoreChart({ data, title = "Risk Score Trend", description = "Visual representation of agent risk over time.", className, range, onRangeChange, rangeNote }: RiskScoreChartProps) {
  return (
    <Card className={className}>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>{title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          {range && onRangeChange && (
            <div className="flex gap-1" role="group" aria-label="Time range">
              {(Object.keys(TIME_RANGE_LABELS) as TimeRange[]).map((option) => (
                <Button
                  key={option}
                  variant={range === option ? "default" : "outline"}
                  size="sm"
                  onClick={() => onRangeChange(option)}
                >
                  {option}
                </Button>
              ))}
            </div>
          )}
        </div>
        {rangeNote && (
          <p className="text-xs text-muted-foreground">{rangeNote}</p>
        )}
      </CardHeader>
      <CardContent>
        <ChartContainer config={chartConfig} className="h-[250px] w-full">
          <AreaChart
            accessibilityLayer
            data={data}
            margin={{
              left: 12,
              right: 12,
              top: 12
            }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="date"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              tickFormatter={(value) => new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              domain={[0, 100]}
            />
            <ChartTooltip
              cursor={false}
              content={<ChartTooltipContent 
                indicator="dot"
                labelFormatter={(label, payload) => {
                  return `Date: ${new Date(payload?.[0]?.payload?.date).toLocaleDateString()}`
                }}
              />}
            />
            <defs>
              <linearGradient id="fillRiskScore" x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="5%"
                  stopColor="var(--color-riskScore)"
                  stopOpacity={0.8}
                />
                <stop
                  offset="95%"
                  stopColor="var(--color-riskScore)"
                  stopOpacity={0.1}
                />
              </linearGradient>
            </defs>
            <Area
              dataKey="riskScore"
              type="natural"
              fill="url(#fillRiskScore)"
              stroke="var(--color-riskScore)"
              stackId="a"
            />
          </AreaChart>
        </ChartContainer>
      </CardContent>
    </Card>
  )
}
