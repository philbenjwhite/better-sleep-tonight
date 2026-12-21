"use client";

import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  Suspense,
} from "react";
import { useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import Image from "next/image";
import { Button } from "@/components/Button";
import { EmailCaptureForm } from "@/components/EmailCaptureForm";
import {
  AnimatedQuestionBlock,
  CMSAnswerOption,
  CMSQuestionContent,
} from "@/components/QuestionBlock";
import {
  VideoAvatarProvider,
  VideoAvatar,
  useVideoAvatar,
  VideoState,
} from "@/components/VideoAvatar";
import type { StoredAnswer } from "@/components/DevPanel";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { BackButton } from "@/components/BackButton";
import { NextButton } from "@/components/NextButton";
import {
  SpeechBubbleSequence,
  SubtitleCue,
} from "@/components/SpeechBubbleSequence";
import { parseVtt, getVttPathFromVideo } from "@/lib/subtitles";
import type {
  MattressSize,
  MattressFeel,
} from "@/components/MattressRecommendation";
import type { ActionPromptContent } from "@/components/ActionPrompt";
import type { StoreLocationsContent } from "@/components/StoreLocations";
import { StepIndicator } from "@/components/StepIndicator";
import {
  trackQuizEvent,
  trackQuizBack,
  trackBookRestTestIntent,
  trackFormSubmissionConversion,
} from "@/lib/analytics/conversionTracking";
import { createSessionId } from "@/lib/analytics/sessionId";

/**
 * The step the email is asked for on, and the id its answer is stored under.
 *
 * The ask lives inside the summary video step rather than being a step of its
 * own. A new step would shift every index after it, which breaks resumable
 * sessions inside the 7-day window, ?step=N links, the analytics step numbers
 * and the back button's answer pruning, all at once.
 */
const EMAIL_CAPTURE_ON_STEP = "video-step-1";
const EMAIL_CAPTURE_STEP_ID = "email-capture";

/**
 * What Ashley does once the closing segment ends: a 6.1s loop in which she
 * waves, touches her glasses and settles back into her idle pose. It was
 * generated from the closing take's last frame, which the closing segment
 * holds as it ends, so the hand-off does not jump. Its last half second
 * blends toward its first frame, so it repeats without one either. The
 * thank-you page keeps the plain idle loop.
 */
const CLOSING_LOOP_SRC = "/videos/ashley/ashley-closing-loop.mp4";

/**
 * Answers that are not addressable by step index.
 *
 * handleBack prunes answers by slicing the steps array, so an answer whose id
 * is not a step id is dropped on any move backwards. The captured email has
 * already been given and already sent, so re-asking for it would be both rude
 * and double-counted.
 */
const NON_STEP_ANSWER_IDS = new Set([EMAIL_CAPTURE_STEP_ID]);

/**
 * The mattresses this person is about to be shown.
 *
 * Two answers away from being derivable at any point after q6: which options
 * the results step carries, and whether they sleep alone. The results step
 * itself works this out when its CTA is clicked, but the CRM record is now
 * written a step earlier, before that click has happened. Without this the
 * Product_Recommendations field goes empty for everyone, since nothing writes
 * to Epsilon after the email.
 */
function shownProductOptions(steps: FlowStep[], answers: StoredAnswer[]) {
  const resultsStep = steps.find(
    (step) => step._template === "productRecommendationsStep",
  );
  const options =
    resultsStep?.productRecommendationsContent?.mattressOptions ||
    DEFAULT_PRODUCT_RECOMMENDATIONS.mattressOptions;
  const sleepAlone =
    answers.find((a) => a.stepId === "q6-sleep-alone-or-partner")?.value ===
    "alone";
  return sleepAlone ? options.slice(0, 2) : options;
}

function deriveShownProducts(
  steps: FlowStep[],
  answers: StoredAnswer[],
): { ids: string; names: string } {
  const shown = shownProductOptions(steps, answers);
  return {
    ids: shown.map((p) => p.id).join(","),
    names: shown.map((p) => p.productName).join(", "),
  };
}

// Lazy-load late-stage step components (not needed until user progresses)
const RecoveryModal = dynamic(() =>
  import("@/components/RecoveryModal").then((m) => m.RecoveryModal)
);
const MattressRecommendation = dynamic(() =>
  import("@/components/MattressRecommendation").then(
    (m) => m.MattressRecommendation
  )
);
const ProductRecommendations = dynamic(() =>
  import("@/components/ProductRecommendations").then(
    (m) => m.ProductRecommendations
  )
);
const ActionPrompt = dynamic(() =>
  import("@/components/ActionPrompt").then((m) => m.ActionPrompt)
);
// Still used by the booking CTA step, which renders its CTA cards and email
// capture with the map and store list switched off.
const StoreLocations = dynamic(() =>
  import("@/components/StoreLocations").then((m) => m.StoreLocations)
);
import { useProgressPersistence } from "@/hooks";
import {
  FLOWS,
  MANUAL_CTA_LABELS,
  DEFAULT_PRODUCT_RECOMMENDATIONS,
  getProgressSteps,
  getFlowHeadline,
  getFlowSubheadline,
  logFlowData as logFlowDataUtil,
  type FlowStep,
} from "@/config";

import styles from "./page.module.css";

function HomeContent() {
  const searchParams = useSearchParams();

  // Flow selection: ?flow=back-pain, ?flow=sleep, etc.
  const flowParam = searchParams.get("flow") || "default";
  const activeFlow = FLOWS[flowParam] || FLOWS["default"];

  // Dev: ?step=N to skip directly to question N (1-indexed)
  const stepParam = searchParams.get("step");
  const initialStep = stepParam ? Math.max(0, parseInt(stepParam, 10) - 1) : 0;
  const skipIntro = stepParam !== null;

  // Track URL step changes for DevPanel navigation
  const [urlStepParam, setUrlStepParam] = useState(stepParam);

  // Progress persistence
  const {
    savedProgress,
    hasSavedProgress,
    saveProgress,
    clearProgress,
    isLoading: isLoadingProgress,
  } = useProgressPersistence();

  const [currentView, setCurrentView] = useState<"intro" | "question">(
    skipIntro ? "question" : "intro",
  );
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [showQuestionBlock, setShowQuestionBlock] = useState(skipIntro);
  const [currentStepIndex, setCurrentStepIndex] = useState(initialStep);
  const [selectedAnswer, setSelectedAnswer] = useState<CMSAnswerOption | null>(
    null,
  );
  // True only between committing a choice and leaving the step. A selection
  // restored by Back is editable, so it leaves this false.
  const [isSelectionLocked, setIsSelectionLocked] = useState(false);
  const [avatarResponse, setAvatarResponse] = useState<string | null>(null);
  const [isShowingResponse, setIsShowingResponse] = useState(false);
  const [hasShownIntro, setHasShownIntro] = useState(skipIntro);
  const [hasSpokenIntro, setHasSpokenIntro] = useState(skipIntro);
  const [avatarStartedTalking, setAvatarStartedTalking] = useState(false);
  const [storedAnswers, setStoredAnswers] = useState<StoredAnswer[]>([]);
  const [isMuted, setIsMuted] = useState(true); // Muted by default
  const [showRecoveryModal, setShowRecoveryModal] = useState(false);
  const [hasHandledRecovery, setHasHandledRecovery] = useState(skipIntro);
  const [isFlowTerminated, setIsFlowTerminated] = useState(false);
  const [terminationMessage, setTerminationMessage] = useState<string | null>(
    null,
  );
  const [selectedMattressSize, setSelectedMattressSize] = useState<
    MattressSize | undefined
  >(undefined);
  const [selectedMattressFeel, setSelectedMattressFeel] = useState<
    MattressFeel | undefined
  >(undefined);
  const [hasSpokenSummary, setHasSpokenSummary] = useState(false);
  const [showBackdrop, setShowBackdrop] = useState(false);
  const [backdropHasAnimated, setBackdropHasAnimated] = useState(false);

  const [videoSubtitleCues, setVideoSubtitleCues] = useState<SubtitleCue[]>([]);

  // Stable session ID for Epsilon event tracking (persists across re-renders, new per page load)
  const sessionId = useMemo(
    () => createSessionId(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // GA4 step progression tracker — replaces per-step Epsilon tracking
  const trackStepGA4 = useCallback(
    (
      answer: { stepId: string; value: string; label: string },
      extra?: Record<string, unknown>,
    ) => {
      trackQuizEvent("quiz_step", currentStepIndex, {
        step_id: answer.stepId,
        flow_id: flowParam,
        answer_value: answer.value,
        answer_label: answer.label,
        ...extra,
      });
    },
    [currentStepIndex, flowParam],
  );

  // Video avatar hook
  const {
    videoState,
    isPlaying,
    isNearingEnd,
    isLooping,
    play,
    pause,
    skip,
    seek,
    preloadMultiple,
    currentTime,
    currentVideoId,
  } = useVideoAvatar();

  // Set when the user skips the current video. Two video steps normally pause at
  // the end and wait for a manual CTA (see MANUAL_CTA_LABELS); a skip should
  // advance past them straight away rather than reveal that button, so the
  // advance handler treats this as an override. Reset on every step change.
  const wasSkippedRef = useRef(false);

  const handleSkipVideo = useCallback(() => {
    wasSkippedRef.current = true;
    skip();
  }, [skip]);

  // Track when video starts/stops playing (replaces avatarStartedTalking/isAvatarTalking)
  const isVideoPlaying = isPlaying;
  // Only a genuine load/decode failure. An autoplay refusal is VideoState.BLOCKED
  // and is handled by VideoAvatar's tap-to-play control, not by advancing.
  const isVideoErrored = videoState === VideoState.ERROR;

  // Dev mode: auto-play intro video when skipping intro
  useEffect(() => {
    if (skipIntro && videoState === VideoState.IDLE) {
      play("avatar-intro");
    }
  }, [skipIntro, videoState, play]);

  // Sync state when URL step param changes (for DevPanel navigation)
  useEffect(() => {
    if (stepParam !== urlStepParam) {
      setUrlStepParam(stepParam);

      if (stepParam === null) {
        // Going to intro
        setCurrentView("intro");
        setShowQuestionBlock(false);
        setShowBackdrop(false);
        setBackdropHasAnimated(false);
        setHasShownIntro(false);
        setHasSpokenIntro(false);
        setAvatarStartedTalking(false);
        setIsShowingResponse(false);
        setAvatarResponse(null);
        setHasSpokenSummary(false);
        setCurrentStepIndex(0);
      } else {
        // Going to a specific step
        const newStepIndex = Math.max(0, parseInt(stepParam, 10) - 1);
        setCurrentView("question");
        setCurrentStepIndex(newStepIndex);
        setShowQuestionBlock(true);
        setShowBackdrop(true);
        setBackdropHasAnimated(true);
        setHasShownIntro(true);
        setHasSpokenIntro(true);
        setIsShowingResponse(false);
        setAvatarResponse(null);
        setHasSpokenSummary(false);
        setAvatarStartedTalking(false);
      }
    }
  }, [stepParam, urlStepParam]);

  // Show recovery modal if saved progress exists (and matches current flow)
  useEffect(() => {
    if (
      !isLoadingProgress &&
      hasSavedProgress &&
      !hasHandledRecovery &&
      savedProgress &&
      savedProgress.flowId === flowParam &&
      currentView === "intro"
    ) {
      setShowRecoveryModal(true);
    }
  }, [
    isLoadingProgress,
    hasSavedProgress,
    hasHandledRecovery,
    savedProgress,
    flowParam,
    currentView,
  ]);

  // Handle continuing from saved progress
  const handleContinueProgress = useCallback(() => {
    if (savedProgress) {
      setStoredAnswers(savedProgress.answers);
      setCurrentStepIndex(savedProgress.currentStepIndex);
      setShowRecoveryModal(false);
      setHasHandledRecovery(true);
      setHasShownIntro(true);
      setHasSpokenIntro(true);

      // Go directly to question view
      setIsTransitioning(true);
      setIsMuted(false);

      const steps = activeFlow.steps as FlowStep[];
      const recoveredStep = steps[savedProgress.currentStepIndex];

      setTimeout(() => {
        setCurrentView("question");
        setIsTransitioning(false);
        // Show question block and play video at the same time so audio/subtitles stay in sync
        setTimeout(() => {
          setShowBackdrop(true);
          setBackdropHasAnimated(true);
          setShowQuestionBlock(true);
          if (recoveredStep?.video) {
            play(recoveredStep.video);
          }
        }, 500);
      }, 500);
    }
  }, [savedProgress, activeFlow, play]);

  // Handle starting fresh
  const handleStartFresh = useCallback(() => {
    clearProgress();
    setShowRecoveryModal(false);
    setHasHandledRecovery(true);
  }, [clearProgress]);

  // Track when video starts playing (to know when it's safe to check for stop)
  useEffect(() => {
    if (isVideoPlaying) {
      setAvatarStartedTalking(true);
    }
  }, [isVideoPlaying]);

  // Get flow data from CMS (uses activeFlow based on ?flow= param)
  const flowSteps = activeFlow.steps as FlowStep[];
  const introScreen = activeFlow.introScreen as
    | {
        avatarImage?: string;
        backgroundVideo?: string;
        headline: string;
        subheadline: string;
        secondarySubheadline?: string;
        primaryButtonText: string;
        audioNotice?: string;
      }
    | undefined;
  // All steps are now valid flow steps (using templates)
  const questionSteps = flowSteps;
  const currentStep = questionSteps[currentStepIndex];
  const isMattressRecommendationStep =
    currentStep?._template === "mattressRecommendationStep";
  const isVideoStep = currentStep?._template === "videoStep";
  const isProductRecommendationsStep =
    currentStep?._template === "productRecommendationsStep";
  const isSeeOptionsStep = currentStep?._template === "seeOptionsStep";
  const isBookingCtaStep = currentStep?._template === "bookingCtaStep";
  const isQuestionStep = currentStep?._template === "questionStep";
  // Steps that push the avatar offstage to give their content the full page.
  const avatarHidden = isProductRecommendationsStep;

  /*
    Derived from the answers rather than held separately, so it survives a
    refresh and a resumed session for free: answers are already persisted.
  */
  const capturedEmail =
    storedAnswers.find((answer) => answer.stepId === EMAIL_CAPTURE_STEP_ID)
      ?.value ?? null;

  /*
    The step asks whether or not the address is already in, because Ashley's
    script asks either way. Gating the field on "not yet captured" meant that
    stepping back onto this step replayed her asking for an address with no
    field to put it in, and a live See My Results, Skip and Next beside her.
    Nothing escaped, since the results are unreachable without giving it once,
    but a step that asks and then offers three ways past itself reads exactly
    like a hole. capturedEmail now seeds the field instead of removing it.
  */
  const isEmailAskStep = currentStep?.stepId === EMAIL_CAPTURE_ON_STEP;
  /*
    The cue where Ashley asks for the address. Since the December recording it
    is no longer the last one: the $200 rest-test offer follows it, and Skip
    landing there would jump past the ask. Found by its words, falling back to
    the last cue for a recording that ends on the ask.
  */
  const emailAskCue = isEmailAskStep
    ? (videoSubtitleCues.find((cue) => /email address/i.test(cue.text)) ??
      videoSubtitleCues[videoSubtitleCues.length - 1])
    : undefined;
  const isBeforeEmailAsk =
    emailAskCue !== undefined && currentTime < emailAskCue.startTime;

  // Skip on the summary jumps to Ashley asking for the email, not past it.
  const handleSkipToEmailAsk = useCallback(() => {
    if (emailAskCue) seek(emailAskCue.startTime);
  }, [emailAskCue, seek]);

  /**
   * Whether there is a segment left to skip past.
   *
   * Offered while a non-looping segment still has content left to play. The
   * closing idle loop has nothing after it, and nothing follows the booking
   * step at all. This rule used to live inside VideoAvatar, next to the skip
   * control it gated; it moved out with the control itself.
   *
   * Restricted to video steps. On a question step the avatar is holding, but
   * the next segment is often preloaded and sitting in READY, which used to
   * offer a Skip that forced an already-finished clip to its end and changed
   * nothing the user could see.
   */
  const canAdvanceVideo =
    isVideoStep &&
    !isLooping &&
    !isBookingCtaStep &&
    // Results steps push the avatar offstage. The old skip control went with it
    // and was hidden by that same class; this one lives in the footer, so it has
    // to opt out itself rather than inherit the frame's visibility.
    !avatarHidden &&
    /*
      On the step that asks for an email, only until the ask itself. Skip
      there fast-forwards to the closing cue (see handleSkipToEmailAsk) rather
      than advancing, since advancing would carry the user past the one thing
      the step is for. Once she is asking, there is nothing left to skip to.
      Without cues there is no ask to seek to, so the old rule holds: no Skip.
    */
    (!isEmailAskStep || isBeforeEmailAsk) &&
    (videoState === VideoState.LOADING ||
      videoState === VideoState.READY ||
      videoState === VideoState.PLAYING ||
      videoState === VideoState.PAUSED ||
      videoState === VideoState.BLOCKED);

  // GA4: fire view_item for each product when recommendations step is shown
  // GA4: fire quiz_complete when the user reaches the final step
  useEffect(() => {
    if (currentStepIndex === questionSteps.length - 1) {
      trackQuizEvent("quiz_complete", currentStepIndex, {
        flow_id: flowParam,
      });
    }
  }, [currentStepIndex, questionSteps.length, flowParam]);

  // Pause video at last subtitle cue end for steps with manual CTA
  // This prevents the fade-to-black at the end of the video
  useEffect(() => {
    const stepId = currentStep?.stepId;
    const hasManualCta = stepId != null && stepId in MANUAL_CTA_LABELS;
    if (!hasManualCta || !isVideoPlaying || videoSubtitleCues.length === 0)
      return;

    const lastCue = videoSubtitleCues[videoSubtitleCues.length - 1];
    if (currentTime >= lastCue.endTime) {
      pause();
    }
  }, [
    currentStep?.stepId,
    isVideoPlaying,
    videoSubtitleCues,
    currentTime,
    pause,
  ]);

  // Reset hasSpokenSummary when step changes to ensure video steps can play
  useEffect(() => {
    setHasSpokenSummary(false);
    wasSkippedRef.current = false;
  }, [currentStepIndex]);

  // Get intro video from intro screen config (used as background on intro screen)
  const introVideo =
    introScreen?.backgroundVideo || "/uploads/Mattress_Shopping.mp4";

  // Get intro message from the first video step's script (shown in speech bubble during intro)
  const firstVideoStep = questionSteps.find(
    (step) => step._template === "videoStep",
  );
  const introMessage = firstVideoStep?.script || "";

  // Preload only the next upcoming video(s) based on connection quality
  // Runs on intro screen (preloads first video) and on each step change (preloads next videos)
  useEffect(() => {
    const startIndex = currentView === "intro" ? 0 : currentStepIndex + 1;
    const upcomingVideos: string[] = [];

    for (let i = startIndex; i < flowSteps.length; i++) {
      const step = flowSteps[i];
      if (step._template === "videoStep" && step.video) {
        upcomingVideos.push(step.video);
      }
      // Also preload the closing loop when approaching booking CTA
      if (step._template === "bookingCtaStep") {
        upcomingVideos.push(CLOSING_LOOP_SRC);
      }
      // Stop collecting once we have enough candidates — preloadMultiple
      // will limit based on connection quality
      if (upcomingVideos.length >= 3) break;
    }

    if (upcomingVideos.length > 0) {
      preloadMultiple(upcomingVideos);
    }
  }, [currentView, currentStepIndex, flowSteps, preloadMultiple]);

  const logFlowData = useCallback(
    (answers: StoredAnswer[], context?: string) => {
      return logFlowDataUtil(
        {
          flowId: flowParam,
          currentStepIndex,
          totalSteps: questionSteps.length,
          selectedMattressSize,
          selectedMattressFeel,
          answers,
        },
        context,
      );
    },
    [
      flowParam,
      currentStepIndex,
      questionSteps.length,
      selectedMattressSize,
      selectedMattressFeel,
    ],
  );

  const handleBegin = useCallback(async () => {
    trackQuizEvent("quiz_start", 0, { flow_id: flowParam });
    setIsTransitioning(true);

    // Check if first step is a video step - if so, start playback immediately
    // This is CRITICAL for mobile: video.play() must be called synchronously
    // within the user gesture (click) handler to satisfy autoplay policies
    const firstStep = questionSteps[0];
    if (firstStep?._template === "videoStep" && firstStep.video) {
      // Start video immediately within user gesture context
      // Keep muted initially for mobile autoplay compliance, unmute after play starts
      play(firstStep.video);

      // Unmute after a short delay to allow playback to start
      // This works because mobile browsers allow unmuting after user-initiated play
      setTimeout(() => {
        setIsMuted(false);
      }, 100);
    } else {
      // No video step - unmute immediately
      setIsMuted(false);
    }

    setTimeout(() => {
      setCurrentView("question");
      setIsTransitioning(false);
      // Show question block immediately - video step will handle playing
      setShowBackdrop(true);
      setBackdropHasAnimated(true);
      setShowQuestionBlock(true);
      setHasShownIntro(true);
      setHasSpokenIntro(true);
    }, 500); // Match CSS transition duration
  }, [questionSteps, play]);

  const handleVolumeToggle = useCallback(() => {
    setIsMuted((prev) => !prev);
  }, []);

  /**
   * Step back one step.
   *
   * Every step is reachable in reverse, including the intro screen from the
   * first step. Going back has to undo the step it leaves, not just decrement
   * the index: answers recorded at or after the target step are dropped so
   * re-answering appends rather than duplicates, and any state derived from
   * those answers (the mattress selection) is cleared along with them. Saved
   * progress is rewritten to match, otherwise a reload would restore the step
   * the user just backed out of.
   */
  const handleBack = useCallback(() => {
    if (isTransitioning) return;

    pause();
    setVideoSubtitleCues([]);
    setSelectedAnswer(null);
    setIsSelectionLocked(false);
    setAvatarResponse(null);
    setIsShowingResponse(false);
    setAvatarStartedTalking(false);
    setHasSpokenSummary(false);
    setIsFlowTerminated(false);
    setTerminationMessage(null);
    wasSkippedRef.current = false;

    // From the first step, back returns to the intro screen.
    if (currentStepIndex === 0) {
      trackQuizBack(currentStepIndex, -1, { flow_id: flowParam });
      setCurrentView("intro");
      setShowQuestionBlock(false);
      setShowBackdrop(false);
      setBackdropHasAnimated(false);
      setHasShownIntro(false);
      setHasSpokenIntro(false);
      setIsMuted(true);
      // An explicit step back is not a returning visit, so the recovery modal
      // must not reappear over the intro screen.
      setHasHandledRecovery(true);
      return;
    }

    const targetIndex = currentStepIndex - 1;
    trackQuizBack(currentStepIndex, targetIndex, {
      flow_id: flowParam,
      step_id: questionSteps[targetIndex]?.stepId,
    });

    const retainedStepIds = new Set(
      questionSteps
        .slice(0, targetIndex)
        .map((step, index) => step.stepId || `step-${index}`),
    );
    const updatedAnswers = storedAnswers.filter(
      (answer) =>
        retainedStepIds.has(answer.stepId) ||
        NON_STEP_ANSWER_IDS.has(answer.stepId),
    );

    // Re-select whatever the user picked on the step being returned to, so it
    // reads as a revision rather than a blank question.
    const targetStep = questionSteps[targetIndex];
    const targetStepId = targetStep?.stepId || `step-${targetIndex}`;
    const previousValue = storedAnswers.find(
      (answer) => answer.stepId === targetStepId,
    )?.value;
    setSelectedAnswer(
      targetStep?.answerOptions?.find(
        (option) => option.value === previousValue,
      ) ?? null,
    );

    // Clear state captured by any step we are returning to or past
    const revisitedTemplates = new Set(
      questionSteps.slice(targetIndex).map((step) => step._template),
    );
    if (revisitedTemplates.has("mattressRecommendationStep")) {
      setSelectedMattressSize(undefined);
      setSelectedMattressFeel(undefined);
    }

    setStoredAnswers(updatedAnswers);
    setCurrentStepIndex(targetIndex);
    saveProgress({
      flowId: flowParam,
      currentStepIndex: targetIndex,
      answers: updatedAnswers,
    });

    // Show the step wrapper again. Video steps re-run their own effect from
    // here — it is gated on showQuestionBlock, and hides the block itself once
    // the segment starts — so the previous segment replays rather than the
    // step landing on a frozen last frame.
    setShowBackdrop(true);
    setBackdropHasAnimated(true);
    setShowQuestionBlock(true);
  }, [
    isTransitioning,
    currentStepIndex,
    questionSteps,
    storedAnswers,
    saveProgress,
    flowParam,
    pause,
  ]);

  // Mark intro as spoken when video starts playing
  useEffect(() => {
    if (currentView === "question" && isVideoPlaying && !hasSpokenIntro) {
      setHasSpokenIntro(true);
    }
  }, [currentView, isVideoPlaying, hasSpokenIntro]);

  // Show question block when video is nearing end (1 second before)
  // This creates a smooth overlap transition
  useEffect(() => {
    if (
      currentView === "question" &&
      hasSpokenIntro &&
      avatarStartedTalking &&
      isNearingEnd &&
      !hasShownIntro
    ) {
      // Start showing overlay ~1 second before video ends
      setShowBackdrop(true);
      setBackdropHasAnimated(true);
      setShowQuestionBlock(true);
      setHasShownIntro(true);
    }
  }, [
    currentView,
    hasSpokenIntro,
    avatarStartedTalking,
    isNearingEnd,
    hasShownIntro,
  ]);

  // Handle video step - play video if videoId is specified
  useEffect(() => {
    if (
      isVideoStep &&
      currentStep &&
      showQuestionBlock &&
      !isShowingResponse &&
      !hasSpokenSummary
    ) {
      const scriptText = currentStep.script || "";
      const videoPath = currentStep.video;

      // Clear previous subtitle cues before loading new ones
      setVideoSubtitleCues([]);

      // Mark summary as spoken so we don't repeat it
      setHasSpokenSummary(true);

      // Hide question block and backdrop, show the script in speech bubble
      setShowQuestionBlock(false);
      setShowBackdrop(false);
      setBackdropHasAnimated(false);
      setAvatarResponse(scriptText);
      setIsShowingResponse(true);
      setAvatarStartedTalking(true);

      // If video is specified, play it and fetch VTT subtitles
      if (videoPath) {
        // Fetch VTT file for subtitle timing
        const vttPath = getVttPathFromVideo(videoPath);
        fetch(vttPath)
          .then((res) =>
            res.ok ? res.text() : Promise.reject("VTT not found"),
          )
          .then((vttContent) => {
            const track = parseVtt(vttContent);
            setVideoSubtitleCues(track.cues);
          })
          .catch(() => {
            setVideoSubtitleCues([]); // Fall back to timer-based mode
          });

        // Always call play() when starting a new video step
        // This ensures video plays on iOS Safari where state transitions may be delayed
        // Skip only if video is already playing the same video
        const isPlayingSameVideo =
          videoState === VideoState.PLAYING && currentVideoId === videoPath;
        if (!isPlayingSameVideo) {
          play(videoPath);
        }
      } else {
        // No video - auto-advance after showing text
        setVideoSubtitleCues([]); // No sync mode
        setTimeout(() => {
          setAvatarStartedTalking(false);
        }, 3000); // Show summary for 3 seconds
      }
    }
  }, [
    isVideoStep,
    currentStep,
    showQuestionBlock,
    isShowingResponse,
    hasSpokenSummary,
    videoState,
    currentVideoId,
    play,
  ]);

  // Handle video step completion - advance to next step when video ends
  // Important: Check for ENDED state specifically, not just !isPlaying
  // because isPlaying is false during loading too
  const isVideoEnded = videoState === VideoState.ENDED;

  useEffect(() => {
    // Note: We removed avatarStartedTalking from this check because:
    // 1. hasSpokenSummary indicates we started the video step
    // 2. isVideoEnded (ENDED state) confirms video finished playing
    // 3. avatarStartedTalking can be incorrectly reset by other effects
    // A failed video counts as finished: it never reaches ENDED, so without this
    // the step has no exit at all and the user is stranded (the avatar area is
    // blank and no CTA is reachable). Advancing is the only honest recovery,
    // since the segment cannot be played.
    if (
      isVideoStep &&
      isShowingResponse &&
      hasSpokenSummary &&
      (isVideoEnded || isVideoErrored)
    ) {
      const wasSkipped = wasSkippedRef.current;

      // Skip auto-advance for steps that use a manual CTA button — unless the
      // user pressed Skip, which means "move on now", or the video failed, in
      // which case the CTA is gated behind an end state that will never arrive.
      const stepId = currentStep?.stepId;
      const hasManualCta = stepId != null && stepId in MANUAL_CTA_LABELS;
      if (hasManualCta && !wasSkipped && !isVideoErrored) {
        return;
      }

      // Track video watched event via GA4
      if (currentStep?.stepId) {
        trackStepGA4(
          {
            stepId: currentStep.stepId,
            value: "Y",
            label: "Y",
          },
          { skipped: wasSkipped, video_error: isVideoErrored },
        );
      }

      // Video finished - brief moment before advancing
      const timer = setTimeout(() => {
        setIsShowingResponse(false);
        setAvatarResponse(null);
        setAvatarStartedTalking(false);
        setHasSpokenSummary(false); // Reset for next video step

        // Advance to next step
        if (currentStepIndex < questionSteps.length - 1) {
          const nextStep = questionSteps[currentStepIndex + 1];
          const isNextStepQuestion = nextStep?._template === "questionStep";

          setCurrentStepIndex((prev) => prev + 1);

          // Only show backdrop/question block if next step is a question
          if (isNextStepQuestion) {
            setTimeout(() => {
              setShowBackdrop(true);
              setBackdropHasAnimated(true);
              setShowQuestionBlock(true);
            }, 100);
          } else {
            // For non-question steps (video, email capture, etc.), show question block
            // but hide backdrop - the video step effect will handle video steps
            setTimeout(() => {
              setShowBackdrop(false);
              setBackdropHasAnimated(false);
              setShowQuestionBlock(true);
            }, 100);
          }
        }
      }, 500); // 500ms delay after video ends before hiding speech bubble
      return () => clearTimeout(timer);
    }
  }, [
    isVideoStep,
    isShowingResponse,
    isVideoEnded,
    isVideoErrored,
    hasSpokenSummary,
    currentStepIndex,
    questionSteps.length,
    currentStep?.stepId,
    currentStep?.internalName,
    trackStepGA4,
  ]);

  // Handle booking CTA step - play video and load subtitles
  useEffect(() => {
    if (
      isBookingCtaStep &&
      currentStep &&
      showQuestionBlock &&
      !isShowingResponse
    ) {
      const scriptText = currentStep.script || "";
      const videoPath = currentStep.video;

      setVideoSubtitleCues([]);
      setAvatarResponse(scriptText);
      setIsShowingResponse(true);

      if (videoPath) {
        const vttPath = getVttPathFromVideo(videoPath);
        fetch(vttPath)
          .then((res) =>
            res.ok ? res.text() : Promise.reject("VTT not found"),
          )
          .then((vttContent) => {
            const track = parseVtt(vttContent);
            setVideoSubtitleCues(track.cues);
          })
          .catch(() => {
            setVideoSubtitleCues([]);
          });

        const isPlayingSameVideo =
          videoState === VideoState.PLAYING && currentVideoId === videoPath;
        if (!isPlayingSameVideo) {
          play(videoPath);
        }
      }
    }
  }, [
    isBookingCtaStep,
    currentStep,
    showQuestionBlock,
    isShowingResponse,
    videoState,
    currentVideoId,
    play,
  ]);

  // When booking CTA video ends, switch to the closing loop
  useEffect(() => {
    if (
      isBookingCtaStep &&
      videoState === VideoState.ENDED &&
      currentVideoId === currentStep?.video
    ) {
      play(CLOSING_LOOP_SRC, { loop: true });
    }
  }, [isBookingCtaStep, videoState, currentVideoId, currentStep?.video, play]);

  const handleAnswerSelect = useCallback(
    (option: CMSAnswerOption) => {
      setSelectedAnswer(option);
      setIsSelectionLocked(true);

      // Store the answer
      const newAnswer: StoredAnswer = {
        stepId: currentStep?.stepId || `step-${currentStepIndex}`,
        questionText: currentStep?.questionText || "",
        value: option.value,
        label: option.label,
        timestamp: new Date(),
      };
      const updatedAnswers = [...storedAnswers, newAnswer];
      setStoredAnswers(updatedAnswers);
      trackStepGA4(newAnswer);

      // Log flow data after each answer
      logFlowData(updatedAnswers, `Answer: ${option.label}`);

      // Auto-save progress to localStorage
      saveProgress({
        flowId: flowParam,
        currentStepIndex: currentStepIndex + 1, // Save next step index
        answers: updatedAnswers,
      });

      // Step 1: Show selection animation briefly, then start avatar response
      setTimeout(() => {
        // Check if this answer should terminate the flow
        if (option.terminateFlow) {
          // Use termination message if provided, otherwise use avatar response
          const termMessage =
            option.terminationMessage ||
            option.avatarResponse ||
            "Thank you for your time. Based on your answers, our program may not be the best fit for your needs.";

          setShowQuestionBlock(false);
          setShowBackdrop(false);
          setBackdropHasAnimated(false);
          setAvatarResponse(termMessage);
          setIsShowingResponse(true);
          setAvatarStartedTalking(true); // Simulate start for text display
          setIsFlowTerminated(true);
          setTerminationMessage(termMessage);

          // Clear saved progress since flow is complete
          clearProgress();

          // Auto-advance after showing termination text (no video for dynamic content)
          setTimeout(() => setAvatarStartedTalking(false), 4000);
        } else {
          // Normal flow - skip avatar response and go directly to next question
          // (Avatar responses are disabled but CMS fields remain for future use)
          // Keep backdrop visible during transition between questions
          setShowBackdrop(true);
          setBackdropHasAnimated(true);
          setShowQuestionBlock(false);
          setSelectedAnswer(null);
          setIsSelectionLocked(false);

          // Advance to next step after brief pause (backdrop stays visible)
          if (currentStepIndex < questionSteps.length - 1) {
            setCurrentStepIndex((prev) => prev + 1);
            setTimeout(() => {
              setShowQuestionBlock(true);
            }, 100);
          } else {
            // Flow complete - hide backdrop
            setShowBackdrop(false);
            setBackdropHasAnimated(false);
            // Flow complete
          }
        }
      }, 1000); // Pause after selection so user sees their choice before moving on
    },
    [
      currentStep,
      currentStepIndex,
      storedAnswers,
      saveProgress,
      flowParam,
      clearProgress,
      questionSteps.length,
      logFlowData,
      trackStepGA4,
    ],
  );

  /**
   * Carry a revisited question forward on the answer it already has.
   *
   * Stepping back drops the answer for the step it returns to and re-selects
   * the option, so the question is editable rather than settled. Someone who
   * only wanted to check what they had said should not have to click the same
   * option again to get out, so the forward control re-commits it.
   *
   * It goes through the same path a fresh pick takes: tracking, saved progress
   * and the ordering of the stored answers are then identical whether the user
   * kept the answer or re-picked it.
   */
  const handleKeepAnswer = useCallback(() => {
    if (selectedAnswer) handleAnswerSelect(selectedAnswer);
  }, [selectedAnswer, handleAnswerSelect]);

  const handleMattressSelectionComplete = useCallback(
    (selection: {
      size: MattressSize;
      feel: MattressFeel;
      finalPrice: number;
    }) => {
      setSelectedMattressSize(selection.size);
      setSelectedMattressFeel(selection.feel);

      // Store the mattress selection as an answer
      const newAnswer: StoredAnswer = {
        stepId: currentStep?.stepId || `step-${currentStepIndex}`,
        questionText: "Mattress Recommendation",
        value: `${selection.size}-${selection.feel}`,
        label: `Size: ${selection.size}, Feel: ${
          selection.feel
        }, Price: $${selection.finalPrice.toFixed(2)}`,
        timestamp: new Date(),
      };
      const updatedAnswers = [...storedAnswers, newAnswer];
      setStoredAnswers(updatedAnswers);
      trackStepGA4(newAnswer);

      // Log flow data after mattress selection
      logFlowData(
        updatedAnswers,
        `Mattress: ${selection.size} ${selection.feel}`,
      );

      // Auto-save progress
      saveProgress({
        flowId: flowParam,
        currentStepIndex: currentStepIndex + 1,
        answers: updatedAnswers,
      });

      // Get avatar response from the step content (mattress recommendation)
      const response =
        currentStep?.avatarResponse ||
        "Excellent choice! That mattress is perfect for your sleep needs.";

      // Show avatar response (text only), hide backdrop
      setTimeout(() => {
        setShowQuestionBlock(false);
        setShowBackdrop(false);
        setBackdropHasAnimated(false);
        setAvatarResponse(response);
        setIsShowingResponse(true);
        setAvatarStartedTalking(true); // Simulate start for text display

        // Auto-advance after showing text (no video for dynamic content)
        setTimeout(() => setAvatarStartedTalking(false), 3000);
      }, 800);
    },
    [
      currentStep,
      currentStepIndex,
      storedAnswers,
      saveProgress,
      flowParam,
      logFlowData,
      trackStepGA4,
    ],
  );

  // Handle "Book a Rest Test" button - advances directly to the next step
  const handleBookRestTest = useCallback(() => {
    // Which products were shown, by the same rule the CRM payload uses a step
    // earlier. Names, not ids, are what Product_Recommendations carries.
    const { ids: productIds, names: productNames } = deriveShownProducts(
      flowSteps,
      storedAnswers,
    );
    const options =
      currentStep?.productRecommendationsContent?.mattressOptions ||
      DEFAULT_PRODUCT_RECOMMENDATIONS.mattressOptions;
    const sleepAlone =
      storedAnswers.find((a) => a.stepId === "q6-sleep-alone-or-partner")
        ?.value === "alone";
    const shownProducts = sleepAlone ? options.slice(0, 2) : options;

    // GA4: track booking intent — fire once per click with all shown products
    trackBookRestTestIntent(
      shownProducts.map((p) => ({
        id: p.id,
        productName: p.productName,
        price: p.basePrice,
      }))
    );

    const newAnswer: StoredAnswer = {
      stepId: currentStep?.stepId || `step-${currentStepIndex}`,
      questionText: "Product Recommendation",
      value: productIds,
      label: productNames,
      timestamp: new Date(),
    };
    const updatedAnswers = [...storedAnswers, newAnswer];
    setStoredAnswers(updatedAnswers);
    trackStepGA4(newAnswer);

    logFlowData(updatedAnswers, "Book a Rest Test");

    saveProgress({
      flowId: flowParam,
      currentStepIndex: currentStepIndex + 1,
      answers: updatedAnswers,
    });

    // Advance directly to the next step — keep backdrop visible during transition
    setShowBackdrop(true);
    setBackdropHasAnimated(true);
    setShowQuestionBlock(false);
    setHasSpokenSummary(false);

    if (currentStepIndex < questionSteps.length - 1) {
      setCurrentStepIndex((prev) => prev + 1);
      setTimeout(() => {
        setShowQuestionBlock(true);
      }, 100);
    }
  }, [
    currentStep,
    currentStepIndex,
    storedAnswers,
    saveProgress,
    flowParam,
    flowSteps,
    questionSteps.length,
    logFlowData,
    trackStepGA4,
  ]);

  /*
    The closing step's Book a Rest Test is a plain link to Ashley's booking
    engine in a new tab, so all there is to do here is record the intent. With
    the results page gone, the products are the shortlist the sleep report
    carries, by the same rule the CRM payload uses.
  */
  const handleClosingBookRestTest = useCallback(() => {
    trackBookRestTestIntent(
      shownProductOptions(flowSteps, storedAnswers).map((p) => ({
        id: p.id,
        productName: p.productName,
        price: p.basePrice,
      })),
    );
  }, [flowSteps, storedAnswers]);

  const handleTextSubmit = useCallback(
    (value: string) => {
      // Store the answer
      const newAnswer: StoredAnswer = {
        stepId: currentStep?.stepId || `step-${currentStepIndex}`,
        questionText: currentStep?.questionText || "",
        value: value,
        label: value,
        timestamp: new Date(),
      };
      const updatedAnswers = [...storedAnswers, newAnswer];
      setStoredAnswers(updatedAnswers);
      trackStepGA4(newAnswer);

      // Log flow data after text submission
      logFlowData(updatedAnswers, `Text: ${value}`);

      // Auto-save progress to localStorage
      saveProgress({
        flowId: flowParam,
        currentStepIndex: currentStepIndex + 1, // Save next step index
        answers: updatedAnswers,
      });

      // Get the avatar response (text input doesn't have per-option responses)
      const response = "Thank you! Let me continue with the next question.";

      // Hide question block and backdrop, show avatar response (text only)
      setShowQuestionBlock(false);
      setShowBackdrop(false);
      setBackdropHasAnimated(false);
      setAvatarResponse(response);
      setIsShowingResponse(true);
      setAvatarStartedTalking(true); // Simulate start for text display

      // Auto-advance after showing text (no video for dynamic content)
      setTimeout(() => setAvatarStartedTalking(false), 3000);
    },
    [
      currentStep,
      currentStepIndex,
      storedAnswers,
      saveProgress,
      flowParam,
      logFlowData,
      trackStepGA4,
    ],
  );

  // Handle see options button click (CTA at end of summary video)
  const handleSeeOptionsClick = useCallback(() => {
    // Track video watched event via GA4
    if (currentStep?.stepId) {
      trackStepGA4(
        {
          stepId: currentStep.stepId,
          value: "Y",
          label: "Y",
        },
        { skipped: false },
      );
    }

    // Clear video/speech state so we transition cleanly
    setIsShowingResponse(false);
    setAvatarResponse(null);
    setAvatarStartedTalking(false);
    setHasSpokenSummary(false);
    setShowBackdrop(true);
    setBackdropHasAnimated(true);
    setShowQuestionBlock(false);

    if (currentStepIndex < questionSteps.length - 1) {
      setCurrentStepIndex((prev) => prev + 1);
      setTimeout(() => {
        setShowQuestionBlock(true);
      }, 100);
    }
  }, [currentStepIndex, questionSteps.length, currentStep, trackStepGA4]);

  /**
   * The funnel's conversion point, moved here from the booking step.
   *
   * The recommendations are what the person came for, so the address is asked
   * for while they still want something, rather than after they have already
   * been handed it.
   */
  const handleEmailCaptureSubmit = useCallback(
    async (email: string) => {
      /*
        Already sent, and unchanged. Advance without writing a second record:
        the step is being seen again, not answered again. A corrected address
        falls through and is sent, which is the one case worth another write.
      */
      if (capturedEmail !== null && email === capturedEmail) {
        handleSeeOptionsClick();
        return;
      }

      const newAnswer: StoredAnswer = {
        stepId: EMAIL_CAPTURE_STEP_ID,
        questionText: "Email Capture",
        value: email,
        label: email,
        timestamp: new Date(),
      };
      const updatedAnswers = [...storedAnswers, newAnswer];
      setStoredAnswers(updatedAnswers);
      trackStepGA4(newAnswer);
      trackFormSubmissionConversion();
      logFlowData(updatedAnswers, `Email Capture: ${email}`);

      saveProgress({
        flowId: flowParam,
        currentStepIndex,
        answers: updatedAnswers,
      });

      /*
        No keepalive, unlike the booking submit this replaces. Nothing is
        navigating: the step advances in place, so the request completes
        normally.
      */
      /*
        The recommendations ride along on the payload without joining
        storedAnswers. This is the only write to the CRM, and it happens a step
        before the results are shown, so Product_Recommendations has to be
        derived here or it is never written at all. Kept out of storedAnswers
        because the results step pushes its own answer under the same id when
        its CTA is clicked, which would double the GA4 step event.
      */
      const shown = deriveShownProducts(flowSteps, updatedAnswers);
      const crmAnswers = [
        ...updatedAnswers.map((a) => ({
          stepId: a.stepId,
          questionText: a.questionText,
          value: a.value,
          label: a.label,
        })),
        {
          stepId: "product-recommendations-step",
          questionText: "Product Recommendation",
          value: shown.ids,
          label: shown.names,
        },
      ];

      fetch("/api/epsilon/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          email,
          flowId: flowParam,
          answers: crmAnswers,
        }),
      }).catch((err) => console.error("[Epsilon] Submit failed:", err));

      // Advance through the existing handler rather than repeating it. It
      // clears the speech, response flags and backdrop in a specific order.
      handleSeeOptionsClick();
    },
    [
      storedAnswers,
      trackStepGA4,
      logFlowData,
      saveProgress,
      flowParam,
      flowSteps,
      currentStepIndex,
      sessionId,
      handleSeeOptionsClick,
      capturedEmail,
    ],
  );


  // Show next question after avatar response finishes
  // (Skip if in video step or booking CTA step - those have their own handlers)
  useEffect(() => {
    if (
      isShowingResponse &&
      avatarStartedTalking &&
      !isVideoPlaying &&
      !isVideoStep &&
      !isBookingCtaStep
    ) {
      // Avatar finished speaking the response
      const timer = setTimeout(() => {
        // If flow was terminated, don't proceed to next question
        if (isFlowTerminated) {
          // Keep showing the termination message, don't clear it
          setIsShowingResponse(false);
          setSelectedAnswer(null);
          setAvatarStartedTalking(false);
          // Flow stays terminated - user can navigate away or contact support
          return;
        }

        setIsShowingResponse(false);
        setAvatarResponse(null);
        setSelectedAnswer(null);
        setAvatarStartedTalking(false);
        setHasSpokenSummary(false); // Reset for next video step

        if (currentStepIndex < questionSteps.length - 1) {
          setCurrentStepIndex((prev) => prev + 1);
          // Small delay before showing next question (show backdrop first)
          setTimeout(() => {
            setShowBackdrop(true);
            setBackdropHasAnimated(true);
            setShowQuestionBlock(true);
          }, 100);
        } else {
          // End of flow - could navigate to results
          // Flow complete
        }
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [
    isShowingResponse,
    avatarStartedTalking,
    isVideoPlaying,
    isVideoStep,
    isBookingCtaStep,
    currentStepIndex,
    questionSteps.length,
    isFlowTerminated,
    currentStep?._template,
  ]);

  /**
   * The footer's navigation row.
   *
   * Back is there through the funnel, and so is a forward control opposite it.
   * Back on its own drew the eye to the one direction the funnel does not want,
   * and left the row looking like something had failed to render.
   *
   * Both go on the closing step. That step is a confirmation: the email is in,
   * the record is written and the follow-up is sent, so there is nothing ahead
   * to advance to and nothing behind worth undoing. An inert Next implied a
   * step that does not exist, and Back invited people to walk back out of a
   * thing they had already completed. The row is simply absent, the way it is
   * on the intro.
   *
   * The forward control says which of its jobs it is doing. It skips a segment
   * that is still playing, or it carries a question that already has an answer
   * — the state a step back leaves — forward on that answer. On a question
   * waiting to be answered it is present but inert: the questions are the
   * point, so there is no skipping them, and the answer advances the step by
   * itself.
   *
   * Deliberately unchanged by the act of answering. Prose flashes its Next into
   * life the moment an option is picked, and then advances anyway, which is a
   * change of state that means nothing. Ours stays as it is through the pause
   * and leaves with the step.
   */
  const showFunnelNav =
    currentView === "question" && !isTransitioning && !isBookingCtaStep;
  const canKeepAnswer =
    isQuestionStep && selectedAnswer !== null && !isSelectionLocked;
  const funnelNav = (
    <>
      <BackButton onClick={handleBack} />
      {canKeepAnswer ? (
        <NextButton variant="primary" onClick={handleKeepAnswer} />
      ) : canAdvanceVideo ? (
        <NextButton
          label="Skip"
          onClick={isEmailAskStep ? handleSkipToEmailAsk : handleSkipVideo}
        />
      ) : (
        <NextButton disabled />
      )}
    </>
  );

  // Handle tap anywhere on mobile to unmute (only on video steps, not intro)
  const handleScreenTap = useCallback(() => {
    // Only unmute on mobile, on video steps, and only if currently muted
    const isVideoStep = currentStep?._template === "videoStep";
    if (isMuted && window.innerWidth <= 768 && isVideoStep) {
      setIsMuted(false);
    }
  }, [isMuted, currentStep?._template]);

  return (
    <main
      id="main-content"
      className={`${styles.main} ${
        isProductRecommendationsStep ? styles.productRecommendationsPage : ""
      } ${isBookingCtaStep ? styles.bookingCtaPage : ""} ${
        isBookingCtaStep && currentVideoId === currentStep?.video
          ? styles.bookingCtaVideoPlaying
          : ""
      }`}
      onClick={handleScreenTap}
    >
      {/* Video Background - only show on intro */}
      {currentView === "intro" && (
        <>
          <video
            className={`${styles.videoBackground} ${
              isTransitioning ? styles.fadeOut : ""
            }`}
            autoPlay
            loop
            muted
            playsInline
            controls={false}
            poster="/uploads/Mattress_Shopping_poster.webp"
            preload="auto"
          >
            <source src={introVideo} type="video/mp4" />
          </video>

          {/* Gradient Overlay */}
          <div
            className={`${styles.gradientOverlay} ${
              isTransitioning ? styles.fadeOut : ""
            }`}
          />
        </>
      )}

      {/* Header with Logo, Step Indicator, and Volume Button */}
      <Header
        brandName={activeFlow.globalVariables.brandName}
        isMuted={isMuted}
        onVolumeClick={handleVolumeToggle}
        // Nothing on the landing screen has sound, so the toggle waits for Ashley.
        showVolumeButton={currentView !== "intro"}
        centerContent={
          <StepIndicator
            steps={getProgressSteps(currentView, currentStep?._template)}
          />
        }
        mobileContent={
          <StepIndicator
            steps={getProgressSteps(currentView, currentStep?._template)}
          />
        }
      />

      {/* Intro View */}
      {currentView === "intro" && introScreen && (
        <div
          className={`${styles.contentWrapper} ${
            isTransitioning ? styles.fadeOut : styles.fadeIn
          }`}
        >
          <div className={styles.contentInner}>
            {/* Avatar */}
            <div className={styles.avatarContainer}>
              <Image
                src={introScreen.avatarImage || "/images/avatar-2x.png"}
                alt={`${
                  activeFlow.globalVariables.avatarName || "Ashley"
                }, your BetterSleep AI Coach`}
                width={256}
                height={245}
                className={styles.avatar}
                priority
              />
            </div>

            {/* Text Content */}
            <div className={styles.textContent}>
              <h1 className={styles.titlePage}>{getFlowHeadline(flowParam)}</h1>
              <p className={styles.subheadline}>{getFlowSubheadline(flowParam, introScreen.subheadline)}</p>
              {introScreen.secondarySubheadline && (
                <p className={styles.subheadline}>
                  {introScreen.secondarySubheadline}
                </p>
              )}
            </div>

            {/* CTA Section */}
            <div className={styles.ctaSection}>
              {introScreen.audioNotice && (
                <p className={styles.audioNotice}>{introScreen.audioNotice}</p>
              )}
              <Button variant="primary" size="large" onClick={handleBegin}>
                {introScreen.primaryButtonText}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Question View */}
      {/*
        Deliberately not gated on video state. This gate used to require the
        avatar to be "ready", which meant any video failure — including a
        routine iOS autoplay refusal — hid the entire step: no avatar, no speech
        bubble, no CTA. On the booking step nothing advances past it, so that
        was a dead end rather than a glitch. No step's content depends on the
        video, and VideoAvatar degrades on its own (still frame, tap-to-play, or
        an error message), so the view renders regardless.
      */}
      {currentView === "question" && (
        <>
          {/*
            Video Avatar Wrapper. Hidden on the store locations, recommendations
            and zip code steps, but deliberately NOT unmounted: iOS grants its
            autoplay allowance per media element, so tearing the <video> down
            between steps meant the booking step always got a fresh element with
            no allowance and its segment was refused. Keeping one element for the
            whole funnel is what lets later segments play with sound.
          */}
          {(() => {
            return (
            <div
              className={`${styles.questionWrapper} ${styles.fadeIn} ${
                avatarHidden ? styles.avatarOffstage : ""
              }`}
              aria-hidden={avatarHidden || undefined}
            >
              {/* Full-width Gradient Overlay at Bottom - above avatar, below chat bubbles */}
              {!isBookingCtaStep && !isProductRecommendationsStep && (
                <div className={styles.avatarGradientOverlay} />
              )}
              <div className={styles.avatarWrapper}>
                <VideoAvatar
                  className={styles.heygenAvatar}
                  isMuted={isMuted}
                />

                {/* Speech Bubble Sequence - intro message (only show once, before first question) */}
                {!hasShownIntro &&
                  !showQuestionBlock &&
                  !isShowingResponse &&
                  introMessage && (
                    <SpeechBubbleSequence
                      message={introMessage}
                      wordDelay={0.12}
                      paragraphPauseMs={600}
                      className={styles.speechBubbleContainer}
                    />
                  )}

                {/* Avatar Response Bubble - shows after answer selection (not on booking CTA step) */}
                {isShowingResponse && avatarResponse && !isBookingCtaStep && (
                  <SpeechBubbleSequence
                    key={`speech-${currentStepIndex}-${
                      currentStep?.stepId || "unknown"
                    }`}
                    message={avatarResponse}
                    wordDelay={0.15}
                    paragraphPauseMs={600}
                    className={styles.speechBubbleContainer}
                    stayVisible={
                      isVideoPlaying ||
                      (isVideoStep &&
                        currentStep?.stepId != null &&
                        currentStep.stepId in MANUAL_CTA_LABELS)
                    }
                    subtitleCues={
                      isVideoStep && videoSubtitleCues.length > 0
                        ? videoSubtitleCues
                        : undefined
                    }
                    videoCurrentTime={
                      isVideoStep && videoSubtitleCues.length > 0
                        ? currentTime
                        : undefined
                    }
                    ctaButtonText={
                      isVideoStep && !isVideoPlaying
                        ? MANUAL_CTA_LABELS[currentStep?.stepId ?? ""]
                        : undefined
                    }
                    onCtaClick={
                      isVideoStep &&
                      currentStep?.stepId != null &&
                      currentStep.stepId in MANUAL_CTA_LABELS
                        ? handleSeeOptionsClick
                        : undefined
                    }
                    /*
                      The ask replaces the plain advance button in the same
                      slot, on the same trigger, so it appears only once Ashley
                      has finished asking for it rather than over the top of
                      her while she is still speaking.
                    */
                    ctaSlot={
                      isEmailAskStep ? (
                        <EmailCaptureForm
                          onSubmit={handleEmailCaptureSubmit}
                          buttonText={
                            MANUAL_CTA_LABELS[currentStep?.stepId ?? ""]
                          }
                          initialValue={capturedEmail ?? undefined}
                        />
                      ) : undefined
                    }
                  />
                )}

                {/* Booking CTA Speech Bubble - bottom-aligned over avatar, no tail */}
                {isBookingCtaStep && showQuestionBlock && avatarResponse && (
                  <SpeechBubbleSequence
                    key="booking-cta-speech"
                    message={avatarResponse}
                    wordDelay={0.15}
                    paragraphPauseMs={600}
                    className={styles.bookingCtaBubbleContainer}
                    stayVisible
                    hideTail
                    subtitleCues={
                      videoSubtitleCues.length > 0 &&
                      currentVideoId === currentStep?.video
                        ? videoSubtitleCues
                        : undefined
                    }
                    videoCurrentTime={
                      videoSubtitleCues.length > 0 &&
                      currentVideoId === currentStep?.video
                        ? currentTime
                        : undefined
                    }
                  />
                )}
              </div>
            </div>
            );
          })()}

          {/* Persistent Backdrop - stays visible during question transitions */}
          {(showQuestionBlock || showBackdrop) && (
            <div className={styles.questionBlockWrapper}>
              {/* Hide backdrop on booking CTA and video steps to show full view */}
              {!isBookingCtaStep && !isVideoStep && (
                <div
                  className={`${styles.questionBlockBackdrop} ${
                    backdropHasAnimated || skipIntro ? styles.backdropOnly : ""
                  }`}
                />
              )}

              {/* Question Block Content */}
              {showQuestionBlock &&
                isQuestionStep &&
                currentStep?.questionText && (
                  <div className={styles.questionBlockInner}>
                    <AnimatedQuestionBlock
                      questionContent={
                        {
                          questionText: currentStep.questionText,
                          inputType: currentStep.inputType,
                          helperText: currentStep.helperText,
                          isRequired: currentStep.isRequired,
                          answerOptions: currentStep.answerOptions,
                        } as CMSQuestionContent
                      }
                      questionKey={currentStep.stepId}
                      onAnswerSelect={handleAnswerSelect}
                      onTextSubmit={handleTextSubmit}
                      selectedValue={selectedAnswer?.value}
                      selectionLocked={isSelectionLocked}
                    />
                  </div>
                )}

              {/* Mattress Recommendation Step */}
              {/* Note: MattressRecommendation requires complex nested content (sizes, feels arrays) */}
              {/* This step type needs additional CMS schema work to fully support */}
              {showQuestionBlock &&
                isMattressRecommendationStep &&
                currentStep?.mattressRecommendationContent && (
                  <div className={styles.mattressRecommendationInner}>
                    <MattressRecommendation
                      content={currentStep.mattressRecommendationContent}
                      onSelectionComplete={handleMattressSelectionComplete}
                      selectedSize={selectedMattressSize}
                      selectedFeel={selectedMattressFeel}
                    />
                  </div>
                )}

              {/* Product Recommendations Step - 3 mattress options */}
              {showQuestionBlock && isProductRecommendationsStep && (
                <div className={styles.productRecommendationsInner}>
                  <ProductRecommendations
                    content={
                      currentStep?.productRecommendationsContent ||
                      DEFAULT_PRODUCT_RECOMMENDATIONS
                    }
                    maxItems={
                      storedAnswers.find(
                        (a) => a.stepId === "q6-sleep-alone-or-partner",
                      )?.value === "alone"
                        ? 2
                        : undefined
                    }
                    onBookRestTest={handleBookRestTest}
                  />
                </div>
              )}

              {/* Action Prompt Step */}
              {showQuestionBlock && isSeeOptionsStep && (
                <div className={styles.questionBlockInner}>
                  <ActionPrompt
                    content={
                      {
                        promptText: currentStep?.promptText,
                        buttonText: currentStep?.buttonText,
                        avatarResponseOnClick: currentStep?.avatarMessage,
                      } as ActionPromptContent
                    }
                    onContinue={handleSeeOptionsClick}
                  />
                </div>
              )}

              {/* Booking CTA Step - right column */}
              {showQuestionBlock && isBookingCtaStep && (
                <div className={styles.bookingCtaInner}>
                  <StoreLocations
                    content={
                      {
                        headerText: "",
                        ctaBookTitle: currentStep?.ctaBookTitle,
                        ctaBookDescription: currentStep?.ctaBookDescription,
                        ctaBookButtonText: currentStep?.ctaBookButtonText,
                        ctaContactTitle: currentStep?.ctaContactTitle,
                        ctaContactDescription:
                          currentStep?.ctaContactDescription,
                        ctaContactButtonText: currentStep?.ctaContactButtonText,
                      } as StoreLocationsContent
                    }
                    postalCode=""
                    hideMap
                    stackCtas
                    /*
                      No onEmailSubmit: the address was given on the summary,
                      so the rest-test card is a straight link to the booking
                      engine rather than an email gate.
                    */
                    onBookRestTest={handleClosingBookRestTest}
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* Footer with Progress Bar */}
      <Footer
        nav={showFunnelNav ? funnelNav : undefined}
        showProgress={false}
        currentStep={currentStepIndex + 1}
        totalSteps={questionSteps.length}
        showAvatarSection={isBookingCtaStep}
        avatarVideoSrc={
          isBookingCtaStep ? "/videos/ashley/ashley-5-square.mp4" : undefined
        }
        avatarText={isBookingCtaStep ? avatarResponse ?? undefined : undefined}
        isMuted={isMuted}
        avatarMobileOnly={isBookingCtaStep}
      />

      {/* Recovery Modal - shown when user has saved progress */}
      {showRecoveryModal && savedProgress && (
        <RecoveryModal
          savedProgress={savedProgress}
          onContinue={handleContinueProgress}
          onStartFresh={handleStartFresh}
        />
      )}
    </main>
  );
}

// Wrap with Video Avatar Provider and Suspense (required for useSearchParams)
export default function Home() {
  return (
    <Suspense fallback={null}>
      <VideoAvatarProvider>
        <HomeContent />
      </VideoAvatarProvider>
    </Suspense>
  );
}
