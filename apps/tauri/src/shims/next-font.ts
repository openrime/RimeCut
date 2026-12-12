interface FontConfig {
  subsets?: string[];
  weight?: string | string[];
  style?: string | string[];
  display?: string;
  variable?: string;
}

interface FontResult {
  className: string;
  style: { fontFamily: string };
  variable?: string;
}

export function Inter(_config?: FontConfig): FontResult {
  return {
    className: "font-sans",
    style: { fontFamily: "Inter, sans-serif" },
  };
}

export default function googleFont(_config?: FontConfig): FontResult {
  return {
    className: "",
    style: { fontFamily: "sans-serif" },
  };
}
