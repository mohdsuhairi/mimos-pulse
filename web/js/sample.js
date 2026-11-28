/* Starter presentation created for new trainers. */
window.SAMPLE = function () {
  const id = () => Math.random().toString(36).slice(2, 12);
  const opts = (...t) => t.map((text) => ({ id: id(), text }));
  return {
    title: 'Sample: Interactive training session',
    slides: [
      { id: id(), type: 'content', question: "Welcome to today's session", body: 'Join on your phone using the code at the top of the screen.' },
      { id: id(), type: 'wordcloud', question: 'In one word, how are you feeling today?', maxEntries: 2 },
      { id: id(), type: 'poll', question: 'How much experience do you have with this topic?', options: opts('None yet', 'A little', 'Quite a lot', 'I could teach it'), allowMultiple: false },
      { id: id(), type: 'quiz', question: 'Which of these is a renewable energy source?', options: opts('Coal', 'Solar', 'Natural gas', 'Diesel'), correct: 1, timeLimit: 20, points: 1000 },
      { id: id(), type: 'quiz', question: 'What does "AI" stand for?', options: opts('Automated Input', 'Artificial Intelligence', 'Applied Information'), correct: 1, timeLimit: 15, points: 1000 },
      { id: id(), type: 'leaderboard', question: 'Leaderboard' },
      { id: id(), type: 'scale', question: "Rate today's session", statements: ['Content was relevant', 'Trainer was clear', 'I can apply this at work'], min: 1, max: 5, minLabel: 'Disagree', maxLabel: 'Agree' },
      { id: id(), type: 'open', question: 'What is one thing you will do differently after today?', maxEntries: 1 },
      { id: id(), type: 'qa', question: 'Any questions for the trainer?', allowAnonymous: true },
    ],
  };
};
