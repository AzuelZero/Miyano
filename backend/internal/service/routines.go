package service

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"

	"miyano/internal/domain"
	"miyano/internal/ports"
)

// DefaultFitnessLevelID is the level assumed when the user never set one
// (lazy default — never persisted until the user chooses, design decision 5).
const DefaultFitnessLevelID = "beginner"

// Input caps for create/update: unbounded cardinality fed one-insert-per-row
// transactions that held pool connections (audit 03/11).
const (
	maxRoutineNameLen   = 200
	maxDescriptionLen   = 2000
	maxRoutineExercises = 100
	maxRoutineTags      = 20
	maxTagLen           = 50
)

// RoutineService serves the routine use cases: CRUD, tag filtering,
// level management and the scaled/time-computed views (ADR D007).
type RoutineService struct {
	routines ports.RoutineRepository
	levels   ports.FitnessLevelRepository
}

// NewRoutineService wires the service with its ports.
func NewRoutineService(routines ports.RoutineRepository, levels ports.FitnessLevelRepository) *RoutineService {
	return &RoutineService{routines: routines, levels: levels}
}

// RoutineInput is what create and update receive from the transport.
type RoutineInput struct {
	// ID: client-chosen routine id for an offline creation (sync F2); empty
	// lets the database assign one. Update ignores it.
	ID          string
	Name        string
	Description *string
	Exercises   []domain.RoutineExercise
	Tags        []string
}

// RoutineSummary is the list item: identity plus computed time.
type RoutineSummary struct {
	ID            string
	Name          string
	Description   *string
	Tags          []string
	ExerciseCount int
	TotalTimeS    int
	Revision      int64
}

// RoutineDetail is the full view: the base routine plus the variant scaled
// to the user's level and both time estimates.
type RoutineDetail struct {
	Routine           domain.Routine
	ScaledExercises   []domain.RoutineExercise
	Level             domain.FitnessLevel
	TotalTimeS        int
	TotalTimeScaledS  int
}

// Create validates and persists a new routine, returning its full detail.
// created is false when the client's id was already the user's own: the
// stored routine comes back untouched (idempotent replay of an offline
// creation, sync F2).
func (s *RoutineService) Create(ctx context.Context, userID string, in RoutineInput) (RoutineDetail, bool, error) {
	// A client-chosen id must be canonical BEFORE it reaches the database:
	// PostgreSQL answers a bad uuid with a cast error, i.e. a 500.
	if in.ID != "" && !domain.IsUUID(in.ID) {
		return RoutineDetail{}, false, fmt.Errorf("%w: id must be a UUID", ports.ErrInvalidInput)
	}
	if err := validateRoutineInput(in); err != nil {
		return RoutineDetail{}, false, err
	}
	// Lower-cased so the id compares equal on both sides: PostgreSQL stores
	// uuids in lower case and returns them so.
	routine, created, err := s.routines.Create(ctx, userID, strings.ToLower(in.ID), in.Name, in.Description, in.Exercises, in.Tags)
	if err != nil {
		return RoutineDetail{}, false, err
	}
	detail, err := s.detail(ctx, userID, routine)
	if err != nil {
		return RoutineDetail{}, false, err
	}
	return detail, created, nil
}

// Update replaces the routine completely and returns the new detail. A
// non-nil expectedRevision conditions the write (If-Match); a stale revision
// returns *ConflictError with the server's CURRENT detail attached so the
// transport can build the 409 body (sync D1).
func (s *RoutineService) Update(ctx context.Context, userID, routineID string, in RoutineInput, expectedRevision *int64) (RoutineDetail, error) {
	if err := validateRoutineInput(in); err != nil {
		return RoutineDetail{}, err
	}
	routine, err := s.routines.Update(ctx, userID, routineID, in.Name, in.Description, in.Exercises, in.Tags, expectedRevision)
	if err != nil {
		var conflict *ports.ConflictError
		if errors.As(err, &conflict) {
			current, derr := s.detail(ctx, userID, conflict.Current)
			if derr != nil {
				return RoutineDetail{}, derr
			}
			return RoutineDetail{}, &ConflictError{Detail: current}
		}
		return RoutineDetail{}, err
	}
	return s.detail(ctx, userID, routine)
}

// ConflictError carries the server's current detail for the 409 body.
type ConflictError struct {
	Detail RoutineDetail
}

func (e *ConflictError) Error() string { return "routine was modified concurrently" }

// Is makes errors.Is(err, ports.ErrConflict) work through the wrapper.
func (e *ConflictError) Is(target error) bool { return target == ports.ErrConflict }

// ProfileRev exposes the user's monotonic change counter (poll cursor).
func (s *RoutineService) ProfileRev(ctx context.Context, userID string) (int64, error) {
	return s.routines.ProfileRev(ctx, userID)
}

// Get returns one routine with its scaled variant and time estimates.
func (s *RoutineService) Get(ctx context.Context, userID, routineID string) (RoutineDetail, error) {
	routine, err := s.routines.Get(ctx, userID, routineID)
	if err != nil {
		return RoutineDetail{}, err
	}
	return s.detail(ctx, userID, routine)
}

// List returns the user's routines (optionally by exact tag) as summaries.
func (s *RoutineService) List(ctx context.Context, userID, tag string) ([]RoutineSummary, error) {
	routines, err := s.routines.List(ctx, userID, tag)
	if err != nil {
		return nil, err
	}
	out := make([]RoutineSummary, 0, len(routines))
	for _, r := range routines {
		out = append(out, RoutineSummary{
			ID:            r.ID,
			Name:          r.Name,
			Description:   r.Description,
			Tags:          r.Tags,
			ExerciseCount: len(r.Exercises),
			TotalTimeS:    domain.TotalEstimatedSeconds(r.Exercises),
			Revision:      r.Revision,
		})
	}
	return out, nil
}

// Delete removes one routine (ErrNotFound when missing or not owned).
func (s *RoutineService) Delete(ctx context.Context, userID, routineID string) error {
	return s.routines.Delete(ctx, userID, routineID)
}

// GetLevel returns the user's level, defaulting to beginner when unset.
func (s *RoutineService) GetLevel(ctx context.Context, userID string) (domain.FitnessLevel, error) {
	level, err := s.levels.GetUserLevel(ctx, userID)
	if err == nil {
		return level, nil
	}
	if errors.Is(err, ports.ErrNotFound) {
		return s.levels.GetByID(ctx, DefaultFitnessLevelID)
	}
	return domain.FitnessLevel{}, err
}

// SetLevel fixes the user's level (400 for an unknown one).
func (s *RoutineService) SetLevel(ctx context.Context, userID, levelID string) error {
	if err := s.levels.SetUserLevel(ctx, userID, levelID); err != nil {
		if errors.Is(err, ports.ErrNotFound) {
			return fmt.Errorf("%w: unknown fitness level %q", ports.ErrInvalidInput, levelID)
		}
		return err
	}
	return nil
}

func (s *RoutineService) detail(ctx context.Context, userID string, routine domain.Routine) (RoutineDetail, error) {
	level, err := s.GetLevel(ctx, userID)
	if err != nil {
		return RoutineDetail{}, err
	}

	scaled := make([]domain.RoutineExercise, 0, len(routine.Exercises))
	for _, ex := range routine.Exercises {
		scaled = append(scaled, ex.Scaled(level.ScaleFactor))
	}

	return RoutineDetail{
		Routine:          routine,
		ScaledExercises:  scaled,
		Level:            level,
		TotalTimeS:       domain.TotalEstimatedSeconds(routine.Exercises),
		TotalTimeScaledS: domain.TotalEstimatedSeconds(scaled),
	}, nil
}

func validateRoutineInput(in RoutineInput) error {
	if strings.TrimSpace(in.Name) == "" {
		return fmt.Errorf("%w: name is required", ports.ErrInvalidInput)
	}
	if len(in.Name) > maxRoutineNameLen {
		return fmt.Errorf("%w: name longer than %d characters", ports.ErrInvalidInput, maxRoutineNameLen)
	}
	if in.Description != nil && len(*in.Description) > maxDescriptionLen {
		return fmt.Errorf("%w: description longer than %d characters", ports.ErrInvalidInput, maxDescriptionLen)
	}
	if len(in.Exercises) > maxRoutineExercises {
		return fmt.Errorf("%w: too many exercises (max %d)", ports.ErrInvalidInput, maxRoutineExercises)
	}
	if len(in.Tags) > maxRoutineTags {
		return fmt.Errorf("%w: too many tags (max %d)", ports.ErrInvalidInput, maxRoutineTags)
	}
	for _, tag := range in.Tags {
		if len(tag) > maxTagLen {
			return fmt.Errorf("%w: tag %q longer than %d characters", ports.ErrInvalidInput, tag, maxTagLen)
		}
	}
	for _, ex := range in.Exercises {
		for _, v := range []*int{ex.TargetSets, ex.TargetReps, ex.TargetDurationS, ex.RestS} {
			if v != nil && (*v < 0 || *v > math.MaxInt32) {
				return fmt.Errorf("%w: exercise %q target out of range (0..%d)", ports.ErrInvalidInput, ex.ExerciseID, math.MaxInt32)
			}
		}
	}
	return nil
}
