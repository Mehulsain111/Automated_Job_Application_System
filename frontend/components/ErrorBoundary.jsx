"use client";

import { Component } from "react";

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: error?.message || "Something went wrong.",
    };
  }

  componentDidCatch(error, info) {
    console.error("[ErrorBoundary]", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="flex min-h-screen items-center justify-center bg-[#020617] px-6 text-slate-100">
          <div className="max-w-lg rounded-3xl border border-rose-400/20 bg-rose-500/10 p-8 text-center">
            <h1 className="text-xl font-semibold text-white">
              Dashboard failed to load
            </h1>
            <p className="mt-3 text-sm leading-6 text-rose-100/90">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-6 rounded-2xl bg-white px-5 py-2 text-sm font-semibold text-slate-950"
            >
              Reload page
            </button>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
