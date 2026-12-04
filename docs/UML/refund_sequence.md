# Refund Sequence Diagram
## Digital Payment Gateway Simulation

```mermaid
sequenceDiagram
    autonumber
    actor Customer
    actor Recipient
    participant Frontend as Next.js Client
    participant Controller as RefundController
    participant Service as RefundService
    participant DB as PostgreSQL / DB
    participant Notif as NotificationService

    Customer->>Frontend: Selects completed payment & enters refund reason
    Frontend->>Controller: POST /api/refunds ({ paymentId, reason, amount })
    Controller->>Service: requestRefund(params)
    Service->>DB: Fetch original payment
    
    critical Eligibility Checks
        Service->>Service: Verify payment.status == 'SUCCESS'
        Service->>Service: Verify requesting user is original sender
        Service->>Service: Resolve the authenticated payment recipient
        Service->>DB: Fetch successful and pending refunds
        Service->>Service: Reserve amount within remaining refundable balance
    end

    Service->>DB: Insert Refund record (status: PENDING)
    Service->>Notif: Send REFUND_REQUESTED to recipient and customer
    Service-->>Controller: Return pending request (no balance changes)
    Controller-->>Frontend: 201 Created + pending refund
    Frontend-->>Customer: Show waiting-for-approval status

    Recipient->>Frontend: Review request in refund inbox
    Frontend->>Controller: POST /api/refunds/:id/approve or /reject
    Controller->>Service: respondToRefund(refundId, recipientId, decision)
    Service->>Service: Verify recipient identity and PENDING status
    alt Approved
        Service->>DB: Debit recipient and credit original payer source
        Service->>DB: Insert REFUND ledger transaction; set SUCCESS
        Service->>Notif: Dispatch REFUND_SUCCESS
    else Declined
        Service->>DB: Set REJECTED (no balance changes)
        Service->>Notif: Dispatch REFUND_REJECTED
    end
    Service-->>Controller: Return updated request
    Controller-->>Frontend: 200 OK + decision result
```
