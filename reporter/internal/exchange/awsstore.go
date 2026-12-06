// SPDX-License-Identifier: Apache-2.0

package exchange

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/awscloud"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kubesecret"
)

// AWSStore keeps the key in one AWS Secrets Manager secret of the customer's own account, in the shape the exchange keeps
// it in a Kubernetes Secret: the working key under `ingest-key` (which is what an ECS task definition's `secrets` names, as
// <arn>:ingest-key::), the key in flight under `pending-key`, and the annotations in one object. The namespace of the
// Secrets interface is not used. It makes the secret (Ensure) and deletes it after a refused first install, and changes no
// other.
type AWSStore struct {
	Client *awscloud.Client
	// Name is the secret's name; ARN is filled by Ensure and Get.
	Name string
	ARN  string
}

type awsDocument struct {
	IngestKey   string            `json:"ingest-key,omitempty"`
	PendingKey  string            `json:"pending-key,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

func (s *AWSStore) read(ctx context.Context) (awsDocument, error) {
	value, arn, err := s.Client.GetSecret(ctx, s.Name)
	if awscloud.IsNotFound(err) {
		return awsDocument{}, kubesecret.ErrNotFound
	}
	if err != nil {
		return awsDocument{}, err
	}
	s.ARN = arn
	var doc awsDocument
	if value != "" {
		if err := json.Unmarshal([]byte(value), &doc); err != nil {
			return awsDocument{}, errors.New("the secret does not hold what an install keeps: its value is not the JSON this command writes")
		}
	}
	return doc, nil
}

// Ensure makes the secret when it is not there, empty, and fills ARN.
func (s *AWSStore) Ensure(ctx context.Context) error {
	_, err := s.read(ctx)
	if !errors.Is(err, kubesecret.ErrNotFound) {
		return err
	}
	arn, err := s.Client.CreateSecret(ctx, s.Name, "{}")
	s.ARN = arn
	return err
}

// Get implements Secrets.
func (s *AWSStore) Get(ctx context.Context, _, _ string) (*kubesecret.Secret, error) {
	doc, err := s.read(ctx)
	if err != nil {
		return nil, err
	}
	out := &kubesecret.Secret{Annotations: doc.Annotations, Data: map[string][]byte{}}
	if out.Annotations == nil {
		out.Annotations = map[string]string{}
	}
	if doc.IngestKey != "" {
		out.Data[keyData] = []byte(doc.IngestKey)
	}
	if doc.PendingKey != "" {
		out.Data[pendingKeyData] = []byte(doc.PendingKey)
	}
	return out, nil
}

// Patch implements Secrets: a read, the merge and one write.
func (s *AWSStore) Patch(ctx context.Context, _, _ string, p kubesecret.Patch) error {
	doc, err := s.read(ctx)
	if err != nil {
		return err
	}
	if doc.Annotations == nil {
		doc.Annotations = map[string]string{}
	}
	for name, value := range p.Annotations {
		if value == nil {
			delete(doc.Annotations, name)
		} else {
			doc.Annotations[name] = *value
		}
	}
	for name, value := range p.Data {
		text := ""
		if value != nil {
			text = string(*value)
		}
		switch name {
		case keyData:
			doc.IngestKey = text
		case pendingKeyData:
			doc.PendingKey = text
		}
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	return s.Client.PutSecret(ctx, s.Name, string(raw))
}

// Delete implements Secrets.
func (s *AWSStore) Delete(ctx context.Context, _, _ string) error {
	err := s.Client.DeleteSecret(ctx, s.Name)
	if awscloud.IsNotFound(err) {
		return kubesecret.ErrNotFound
	}
	return err
}
