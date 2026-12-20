import { Bot, PawPrint, Layers, Container, Zap, Boxes, Server, Database, Film, Globe, Shield, ChartColumn, Receipt, ScanLine, BookOpen } from 'lucide-react'

// meta.yaml carries an icon *name* so templates stay data — the mapping to a
// component lives here, shared by the library grid and the detail page.
const ICONS = {
  zap: Zap,
  paw: PawPrint,
  bot: Bot,
  container: Container,
  layers: Layers,
  boxes: Boxes,
  server: Server,
  database: Database,
  film: Film,
  globe: Globe,
  shield: Shield,
  chart: ChartColumn,
  receipt: Receipt,
  scan: ScanLine,
  book: BookOpen
}

export function templateIcon(name) {
  return ICONS[name] || Container
}
