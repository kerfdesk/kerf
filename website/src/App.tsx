import { Calculator } from "./components/Calculator";
import { Capabilities } from "./components/Capabilities";
import { Economics } from "./components/Economics";
import { Features } from "./components/Features";
import { Header } from "./components/Header";
import { Hero } from "./components/Hero";
import { Footer, QuickStart } from "./components/QuickStart";
import { Security } from "./components/Security";
import { Screens } from "./components/Showcase";

// The product page, top to bottom: the hero, the six main functions with their steps, the screenshots, the rest of the list, the savings
// calculator, the security model, the fees and the local API, the quick start with the footer.
export function App() {
  return (
    <>
      <a href="#features" className="btn sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50">
        Skip to content
      </a>
      <Header />
      <main>
        <Hero />
        <Features />
        <Screens />
        <Capabilities />
        <Calculator />
        <Security />
        <Economics />
        <QuickStart />
      </main>
      <Footer />
    </>
  );
}
