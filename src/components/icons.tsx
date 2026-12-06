import { Activity, LineChart, Network } from "lucide-react";
import { Bot, Calculator, GitCompareArrows, LayoutDashboard, FileText, FlaskConical, ShieldAlert, ShieldX, TriangleAlert, Mail, BarChart3, Share2, Layers, LucideProps } from 'lucide-react';

export const Icons = {
  Logo: (props: LucideProps) => (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path>
    </svg>
  ),
  Dashboard: LayoutDashboard,
  AnomalyDetection: ShieldAlert,
  PolicyManagement: FileText,
  ShadowMonitor: GitCompareArrows,
  ViolationAnalysis: FlaskConical,
  PromptInjection: ShieldX,
  BaselineProfiler: LineChart,
  CrossAgentCorrelation: Network,
  DependencyGraph: Share2,
  Maestro: Layers,
  Agents: Bot,
  Incidents: TriangleAlert,
  RiskCalculator: Calculator,
  LiveEvents: Activity,
  Digest: Mail,
  Scorecard: BarChart3,
};

export default Icons;
