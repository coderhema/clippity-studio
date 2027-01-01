import VideoPreview from "@/components/video-preview";

export default function App() {
  return (
    <main className="min-h-screen py-8 sm:py-16">
      <div className="mx-auto w-full max-w-[640px] px-4">
        <VideoPreview demo="/demo.webm" />
      </div>
    </main>
  );
}
